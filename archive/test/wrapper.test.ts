// bin/sync.sh, the entry point of the daily job, run as launchd runs it, in a
// project of its own: a temp folder that holds a copy of the script, a .env with
// nothing in it worth keeping, and a stand-in for the command line that prints
// what it was started with and ends with the exit code it is told (one for the
// sync, one for the copy on another disk that follows it). The three
// tools the script calls by their full paths (notification, network check,
// keep-awake) are stand-ins too, so nothing here shows a notification, opens a
// connection or talks to Garmin, and the wait for the network takes no time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/", import.meta.url));
/** What the script calls by its full path. Each of them gets a stand-in. */
const TOOLS = ["/usr/bin/osascript", "/usr/bin/nc", "/usr/bin/caffeinate"];
const HOST = "personal.connectapi.garmin.com";

const KEY_NOTE = "Garmin отклонил ключ или он не задан. Архив не обновляется.";
const GENERAL_NOTE = "Часть синхронизации не удалась, подробности в sync.log";
const NO_ENV_NOTE = "Не найден файл .env с ключом, синхронизация не запущена";
const BACKUP_NOTE = "Копия архива на другом диске не обновилась, подробности в sync.log";
/** What the notification stand-in records for one notification with this text. */
const notification = (text: string) => `-e display notification "${text}" with title "Архив Garmin"`;

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** For a path inside a shell script: one word, whatever characters the temp folder has in its name. */
const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Builds the throwaway project and returns a way to run its sync.sh.
 *
 *   <tmp>/proj/.env                    one harmless line (left out with envFile: false)
 *   <tmp>/proj/archive/bin/            sync.sh and find-node.sh, the tools' paths replaced
 *   <tmp>/proj/archive/src/cli.ts      the stand-in for the command line
 *   <tmp>/tools/                       osascript, nc, caffeinate, and path/sleep
 *   <tmp>/seen/                        what each stand-in was called with, one line a call
 *   <tmp>/home/.nvm/versions/node/...  the Node that runs this test, where find-node.sh looks first
 */
function project(o: { envFile?: boolean } = {}) {
	const tmp = mkdtempSync(join(tmpdir(), "garmin-archive-wrapper-"));
	cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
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
	const record = (name: string) => `printf '%s\\n' "$*" >>${quoted(join(seenDir, name))}`;
	// Run through /bin/sh, like the script itself: macOS checks every new program file the first time
	// it is started, which takes longer than the whole test.
	const standIn: Record<string, string> = {};
	standIn["/usr/bin/osascript"] = tool(join(tools, "osascript"), record("osascript"));
	// Fails as many times as STUB_NC_FAILS says, then answers that the host is there.
	standIn["/usr/bin/nc"] = tool(join(tools, "nc"), `${record("nc")}\ncalls=$(($(wc -l <${quoted(join(seenDir, "nc"))})))\n[ "$calls" -gt "\${STUB_NC_FAILS:-0}" ]`);
	standIn["/usr/bin/caffeinate"] = tool(join(tools, "caffeinate"), `${record("caffeinate")}\n[ "$1" = "-i" ] && shift\nexec "$@"`);
	// First on PATH, so the pause between two looks at the network takes no time.
	tool(join(tools, "path", "sleep"), record("sleep"));

	// The script itself, with nothing changed but the three paths. Should it come to call another
	// tool by its full path, or one of these by another path, this fails instead of running the real one.
	const script = readFileSync(join(BIN, "sync.sh"), "utf8");
	const called = [...new Set(script.match(/(?<![\w.$"{}-])\/(?:usr\/)?s?bin\/[\w.-]+/g))].sort();
	assert.deepEqual(called, ["/bin/sh", ...TOOLS].sort(), "bin/sync.sh calls, by full path, exactly the tools this test has stand-ins for");
	let patched = script;
	for (const path of TOOLS) {
		assert.ok(script.split("\n").some((line) => !line.startsWith("#") && line.includes(`${path} `)), `bin/sync.sh still runs ${path}`);
		patched = patched.replaceAll(path, `/bin/sh ${quoted(standIn[path]!)}`);
	}
	for (const path of TOOLS) assert.ok(!patched.includes(path), `${path} is replaced everywhere`);
	writeFileSync(join(root, "bin", "sync.sh"), patched);
	writeFileSync(join(root, "bin", "find-node.sh"), readFileSync(join(BIN, "find-node.sh"), "utf8"));

	writeFileSync(
		join(root, "src", "cli.ts"),
		[
			"// Stands in for the archive's command line.",
			'console.log(`stub cli: started with ${JSON.stringify(process.argv.slice(2))}, .env ${process.env.WRAPPER_TEST_ENV_FILE ?? "not loaded"}`);',
			'console.error("stub cli: a line on stderr");',
			'process.exitCode = Number((process.argv[2] === "backup" ? process.env.STUB_BACKUP_EXIT : process.env.STUB_CLI_EXIT) ?? 0);',
			"",
		].join("\n"),
	);
	if (o.envFile !== false) writeFileSync(join(tmp, "proj", ".env"), "WRAPPER_TEST_ENV_FILE=loaded\n");

	const log = join(root, "data", "logs", "sync.log");
	const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
	return {
		tmp,
		root,
		log,
		/** The lines of data/logs/sync.log. */
		logged: () => lines(log),
		/** What a stand-in was called with, one entry a call. */
		seen: (name: "osascript" | "nc" | "caffeinate" | "sleep") => lines(join(seenDir, name)),
		/**
		 * Runs sync.sh to its end, the way launchd starts it: /bin/sh with the script's path. `cli` is the exit code
		 * the stand-in command line ends the sync with, `backup` the one it ends the copy with, `ncFails` how many
		 * looks at the network fail first.
		 */
		run(args: string[] = [], r: { cli?: number; backup?: number; ncFails?: number; script?: string; cwd?: string; env?: Record<string, string> } = {}) {
			const env = {
				PATH: `${join(tools, "path")}:/usr/bin:/bin`,
				HOME: home,
				STUB_CLI_EXIT: String(r.cli ?? 0),
				STUB_BACKUP_EXIT: String(r.backup ?? 0),
				STUB_NC_FAILS: String(r.ncFails ?? 0),
				...r.env,
			};
			// The time limit is for a script that waits for real: no test here should take a second.
			const p = spawnSync("/bin/sh", [r.script ?? join(root, "bin", "sync.sh"), ...args], { encoding: "utf8", cwd: r.cwd ?? tmp, env, timeout: 60_000 });
			return { code: p.status, all: `${p.error ? `${p.error.message}\n` : ""}${p.stdout}${p.stderr}` };
		},
	};
}

/** The line the stand-in command line prints when started with these arguments, the .env loaded. */
const stubLine = (...args: string[]) => `stub cli: started with ${JSON.stringify(args)}, .env loaded`;
/**
 * What the log holds after a sync started with these arguments, and the copy that follows it, which gets neither them nor the key.
 * The daily sync waits up to 15 minutes for a short run that holds the lock (the hourly one, started with it after a wake).
 */
const ranLines = (...args: string[]) => [stubLine("sync", "--wait", "900", ...args), "stub cli: a line on stderr", 'stub cli: started with ["backup"], .env not loaded', "stub cli: a line on stderr"];

describe("bin/sync.sh, the daily job's entry point", () => {
	it("a sync that went well: exit code 0, no notification, and what it printed is in data/logs/sync.log", () => {
		const t = project();
		const r = t.run();
		assert.equal(r.code, 0, r.all);
		assert.equal(r.all, "", "the script itself prints nothing: launchd keeps no output");
		assert.deepEqual(t.logged(), ranLines(), "the key file reached the sync and not the copy, and both streams of each the log");
		assert.deepEqual(t.seen("osascript"), []);
		assert.equal(t.seen("nc").length, 1, "one look at the network before starting");
		assert.ok(t.seen("nc")[0]!.endsWith(` ${HOST} 443`), "at Garmin's own host");
		assert.deepEqual(t.seen("sleep"), []);
		assert.equal(t.seen("caffeinate").length, 2, "the sync and the copy run under caffeinate, so the Mac stays awake for them");
		assert.equal(statSync(t.log).mode & 0o777, 0o600, "the log names activities: for the owner only");
		assert.equal(statSync(join(t.root, "data")).mode & 0o777, 0o700);

		// The next day's run adds to the log.
		assert.equal(t.run().code, 0);
		assert.equal(t.logged().filter((line) => line === stubLine("sync", "--wait", "900")).length, 2);
	});

	it("exit code 2, the key refused or missing, is passed on with the notification about the key", () => {
		const t = project();
		const r = t.run([], { cli: 2 });
		assert.equal(r.code, 2, r.all);
		assert.deepEqual(t.seen("osascript"), [notification(KEY_NOTE)]);
		assert.deepEqual(t.logged(), ranLines());
	});

	for (const code of [1, 3]) {
		it(`exit code ${code} is passed on with the notification that part of the sync failed`, () => {
			const t = project();
			const r = t.run([], { cli: code });
			assert.equal(r.code, code, r.all);
			assert.deepEqual(t.seen("osascript"), [notification(GENERAL_NOTE)]);
			assert.deepEqual(t.logged(), ranLines());
		});
	}

	it("the copy on another disk that did not work, or has waited a week for its disk, has a notification of its own; the exit code stays the sync's", () => {
		const t = project();
		const r = t.run([], { backup: 1 });
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(t.seen("osascript"), [notification(BACKUP_NOTE)]);
		assert.deepEqual(t.logged(), ranLines());

		const u = project();
		const s = u.run([], { cli: 2, backup: 1 });
		assert.equal(s.code, 2, s.all);
		assert.deepEqual(u.seen("osascript"), [notification(KEY_NOTE), notification(BACKUP_NOTE)], "the sync's notification first, then the copy's");
		assert.deepEqual(u.logged(), ranLines());
	});

	it("arguments after sync.sh reach the sync as they were given", () => {
		const t = project();
		const r = t.run(["--budget", "950", "--only", "two words", ""], { cli: 1 });
		assert.equal(r.code, 1, r.all);
		assert.deepEqual(t.logged(), ranLines("--budget", "950", "--only", "two words", ""), "and the copy gets none of them");
	});

	it("no connection to Garmin: it waits, then ends with exit code 0, one line in the log, no notification, and the sync is not started", () => {
		const t = project();
		const r = t.run([], { ncFails: 1000, cli: 1 });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.all, "");
		const logged = t.logged();
		assert.equal(logged.length, 1, logged.join("\n"));
		assert.match(logged[0]!, new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d no connection to ${HOST.replaceAll(".", "\\.")} after about two minutes; nothing done this time$`));
		assert.deepEqual(t.seen("osascript"), [], "the Mac woke up without a network: nothing to bother the owner with");
		assert.deepEqual(t.seen("caffeinate"), []);
		const looks = t.seen("nc").length;
		assert.ok(looks > 1, "it looked more than once");
		assert.equal(t.seen("sleep").length, looks - 1, "with a pause between two looks");
	});

	it("a connection that comes back while it waits: the sync runs, and its exit code is the script's", () => {
		const t = project();
		const r = t.run([], { ncFails: 2, cli: 2 });
		assert.equal(r.code, 2, r.all);
		assert.equal(t.seen("nc").length, 3);
		assert.equal(t.seen("sleep").length, 2);
		assert.deepEqual(t.logged(), ranLines());
		assert.deepEqual(t.seen("osascript"), [notification(KEY_NOTE)]);
	});

	it("a missing .env: exit code 3 with its own notification and a line in the log, and neither the network nor the sync is tried", () => {
		const t = project({ envFile: false });
		const r = t.run();
		assert.equal(r.code, 3, r.all);
		const logged = t.logged();
		assert.equal(logged.length, 1, logged.join("\n"));
		assert.match(logged[0]!, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d .*\/proj\/archive\/\.\.\/\.env is missing or unreadable; sync not started$/);
		assert.deepEqual(t.seen("osascript"), [notification(NO_ENV_NOTE)]);
		assert.deepEqual(t.seen("nc"), []);
		assert.deepEqual(t.seen("caffeinate"), []);
	});

	it("started by a relative path with CDPATH exported it still finds its own folder", () => {
		const t = project();
		// A folder on CDPATH that has a bin/ of its own: where `cd bin/..` goes when CDPATH is left to decide.
		const decoy = join(t.tmp, "decoy");
		mkdirSync(join(decoy, "bin"), { recursive: true });
		const r = t.run(["--budget", "5"], { script: "bin/sync.sh", cwd: t.root, cli: 1, env: { CDPATH: decoy } });
		assert.equal(r.code, 1, r.all);
		assert.equal(r.all, "");
		assert.deepEqual(t.logged(), ranLines("--budget", "5"));
		assert.deepEqual(t.seen("osascript"), [notification(GENERAL_NOTE)]);
		assert.ok(!existsSync(join(decoy, "data")), "nothing was written next to the other bin/");
	});
});

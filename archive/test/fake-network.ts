// Preloaded into the CLI processes that test/cli-sync.test.ts starts. It replaces
// fetch with a small Garmin account held in memory, so the whole `sync` command,
// real client included, runs without a network. Anything sent to another host
// throws (see asFetch).
//
// FAKE_GARMIN picks what the account does:
//   healthy          everything answers
//   refused-key      the token exchange answers 403
//   broken-endpoint  one range endpoint refuses every request with HTTP 400
//   no-file          the download of activity 102 answers HTTP 404; everything else answers
//   types-error      the list of activity types answers HTTP 200 with an error object instead of the list
//   stuck            the key is exchanged, then no data request is ever answered (the run sits there, lock held)
import { addDays, todayIn } from "../src/util.ts";
import { apiError, asFetch, FakeGarmin } from "./fake-garmin.ts";

const SCENARIOS = ["healthy", "refused-key", "broken-endpoint", "no-file", "types-error", "stuck"];
const scenario = process.env.FAKE_GARMIN ?? "healthy";
// A mistyped name must not pass for a healthy account.
if (!SCENARIOS.includes(scenario)) throw new Error(`fake-network: unknown FAKE_GARMIN "${scenario}" (known: ${SCENARIOS.join(", ")})`);

const fake = new FakeGarmin();
const today = todayIn(fake.timeZone);
for (let i = 0; i < 5; i++) fake.addDay(addDays(today, -i));
fake.addActivity(101, `${addDays(today, -3)} 18:15:00`);
fake.addActivity(102, `${addDays(today, -1)} 07:00:00`, { type: "road_biking", distance: 40_000 });
if (scenario === "broken-endpoint") {
	fake.fail = (c) => (c.path.includes("/hrv-service/hrv/daily/") ? apiError(400, c.path, "{}") : undefined);
}
// Garmin lists the activity and gives its detail, but has no file for it.
if (scenario === "no-file") fake.files.delete(102);
if (scenario === "types-error") {
	// What a gateway in front of the endpoint may answer in its place: a well-formed object, and not the list.
	fake.override = (c) => (c.path === "/activity-service/activity/activityTypes/simple" ? { value: { error: "ServiceUnavailable", message: "activity types are not available right now" } } : undefined);
}
const net = asFetch(fake, { tokenStatus: () => (scenario === "refused-key" ? 403 : 200) });
// A request that is never answered. The timer keeps the process alive, as an open connection would.
const never = () => new Promise<Response>(() => setInterval(() => {}, 1000));
globalThis.fetch = (scenario === "stuck"
	? (input: string | URL | Request, init?: RequestInit) => (new URL(String(input)).pathname.endsWith("/token") ? net.fetch(input, init) : never())
	: net.fetch) as typeof fetch;

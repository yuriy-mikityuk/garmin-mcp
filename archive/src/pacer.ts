// Every request to Garmin goes through here: one at a time, spaced out, counted
// against a budget, with one policy for the failures that matter.
//
// Garmin publishes no rate limits and may change them without notice, so the
// archive stays slow on purpose and stops at the first sign of trouble. A run
// that stops early loses nothing: the next one continues where it left off.
import { describeError, statusOf } from "./util.ts";

/** The part of the Garmin client the archive uses. */
export interface GarminLike {
	get(path: string, params?: Record<string, string | number | undefined>): Promise<unknown>;
	getBytes(path: string): Promise<Uint8Array>;
}

export type StopReason = "budget" | "rate_limited" | "auth" | "too_many_failures";

/** Ends the whole run cleanly; not a crash. */
export class StopRun extends Error {
	readonly reason: StopReason;
	constructor(reason: StopReason, message: string) {
		super(message);
		this.name = "StopRun";
		this.reason = reason;
	}
}

/** Requests of the current step keep failing: the step ends, the run goes on with the next one. */
export class StepBroken extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StepBroken";
	}
}

/**
 * One request did not bring an answer to store, and the step may go on: Garmin
 * said the item is not there, refused this one request, or a server error,
 * timeout or network failure survived its retry. Anything else that is thrown
 * is a bug and must not be swallowed.
 */
export class RequestFailed extends Error {
	/** The HTTP status Garmin gave for the path that was asked, if it gave one. */
	readonly status?: number;
	/** Garmin answered that this one item does not exist: an answer about the item, not a failure. */
	readonly notFound: boolean;
	constructor(cause: unknown, status: number | undefined, notFound = false) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = cause instanceof Error ? cause.name : "RequestFailed";
		if (status !== undefined) this.status = status;
		this.notFound = notFound;
	}
}

/**
 * The paths that ask for one thing of one activity: its detail and its file. Only here does
 * HTTP 404 mean "Garmin has no such thing" (its spec documents 404 for nothing else the archive
 * asks, and unknown paths on this host answer 404 too, so anywhere else a 404 is a broken
 * request, not an empty day). And only here is another refusal (400, 403) an answer about that
 * one item, which the archive notes and asks again another day, not a failed request.
 */
const ONE_ITEM = /^\/(activity-service\/activity|download-service\/files\/activity)\/\d+$/;

// The three tests below go by the client's own wording, and only by how a message begins: the
// rest of a message can be text out of Garmin's response body, which must not decide anything.

/** The key was refused at the token exchange, or there is no key. */
const KEY_REFUSED = /^Garmin rejected the Personal API key|^GARMIN_API_KEY is not set/;

/**
 * The client could not get a token. No data request was sent, so whatever status
 * the token endpoint gave says nothing about the path that was asked for.
 */
const TOKEN_FAILURE = /^Garmin token exchange failed \(HTTP \d+\)|^Garmin's token endpoint did not return/;

/** The client refused to read a download because of its size: Garmin did answer, and it is about this one file. */
const TOO_LARGE = /^Garmin's file for \S+ is too large to process/;
const TOO_LARGE_STATUS = 413;

export interface PacerOptions {
	/** Least time between the end of one request and the start of the next. */
	minIntervalMs: number;
	/** Most requests this run may make. */
	budget: number;
	/** How long to wait after an HTTP 429 before the one retry. */
	rateLimitWaitMs?: number;
	/** How long to wait before retrying a server error or timeout. */
	retryWaitMs?: number;
	/** Failed requests in a row, within one step, that end that step. */
	maxConsecutiveFailures?: number;
	/** Failed requests in a row, across steps, that end the run: Garmin or the network is down. */
	maxRunFailures?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	log?: (line: string) => void;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Pacer {
	/**
	 * Requests sent, retries included. The client's own token exchange (one per run, since the
	 * token lasts a day) and its one retry after a 401 are not counted here.
	 */
	requests = 0;
	/** Requests Garmin answered, including "this item is not there". */
	answered = 0;
	/** Attempts that hit a server error, a timeout or a network failure, whether or not the retry then worked. */
	retried = 0;
	private readonly client: GarminLike;
	private readonly o: Required<PacerOptions>;
	private lastEnd = Number.NEGATIVE_INFINITY;
	private stepFailures = 0;
	private runFailures = 0;
	private rateLimited = false;

	constructor(client: GarminLike, o: PacerOptions) {
		this.client = client;
		// Field by field: an option passed as undefined must not wipe out its default.
		this.o = {
			minIntervalMs: o.minIntervalMs,
			budget: o.budget,
			rateLimitWaitMs: o.rateLimitWaitMs ?? 60_000,
			retryWaitMs: o.retryWaitMs ?? 5_000,
			maxConsecutiveFailures: o.maxConsecutiveFailures ?? 3,
			maxRunFailures: o.maxRunFailures ?? 5,
			sleep: o.sleep ?? realSleep,
			now: o.now ?? (() => Date.now()),
			log: o.log ?? (() => {}),
		};
	}

	remaining(): number {
		return Math.max(0, this.o.budget - this.requests);
	}

	/** Failures are counted per step, so one broken endpoint cannot stop the others. */
	startStep(): void {
		this.stepFailures = 0;
	}

	private ok(): void {
		this.answered++;
		this.stepFailures = 0;
		this.runFailures = 0;
	}

	getJson(path: string, params?: Record<string, string>): Promise<unknown> {
		return this.send(path, () => this.client.get(path, params), false);
	}

	getBytes(path: string): Promise<Uint8Array> {
		return this.send(path, () => this.client.getBytes(path), false);
	}

	/** Counts a request that brought no answer. `status` is what the caller may read as Garmin's answer for the path. */
	private fail(err: unknown, status: number | undefined): never {
		this.stepFailures++;
		this.runFailures++;
		// Nothing has been answered for a while, whatever was asked: stop bothering Garmin.
		if (this.runFailures >= this.o.maxRunFailures) {
			throw new StopRun("too_many_failures", `${this.runFailures} requests in a row failed, last: ${describeError(err)}`);
		}
		if (this.stepFailures >= this.o.maxConsecutiveFailures) {
			throw new StepBroken(`${this.stepFailures} requests in a row failed, last: ${describeError(err)}`);
		}
		throw new RequestFailed(err, status);
	}

	private async send<T>(path: string, call: () => Promise<T>, isRetry: boolean): Promise<T> {
		if (this.remaining() <= 0) throw new StopRun("budget", `request budget of ${this.o.budget} is spent`);
		// Measured from the end of the previous request, so whatever the client did inside it
		// (a token exchange, its own retry after a 401) also has the pause behind it.
		const wait = this.lastEnd + this.o.minIntervalMs - this.o.now();
		if (wait > 0) await this.o.sleep(wait);
		this.requests++;
		try {
			const result = await call();
			this.lastEnd = this.o.now();
			this.ok();
			return result;
		} catch (err) {
			this.lastEnd = this.o.now();
			const message = err instanceof Error ? err.message : "";
			const raw = statusOf(err);
			// The key was refused at the token exchange, or a data call got 401 even after the
			// client fetched a fresh token: nothing else will work until the key is replaced.
			if (raw === 401 || KEY_REFUSED.test(message)) {
				throw new StopRun("auth", "Garmin refused the API key (expired, deleted or not set). Create a new key and put it in .env.");
			}
			if (raw === 429) {
				// One wait and one more try per run, wherever the 429 came from. A second 429 ends the run.
				if (this.rateLimited) throw new StopRun("rate_limited", "Garmin answered HTTP 429 a second time in this run; stopping until the next run");
				this.rateLimited = true;
				this.o.log(`HTTP 429 on ${path}; waiting ${Math.round(this.o.rateLimitWaitMs / 1000)} s, then one retry`);
				await this.o.sleep(this.o.rateLimitWaitMs);
				return this.send(path, call, isRetry);
			}
			const tokenFailure = TOKEN_FAILURE.test(message);
			// The token endpoint refused (not 401/403, those are the key): asking again at once will not help.
			if (tokenFailure && raw !== undefined && raw < 500) this.fail(err, undefined);
			const status = tokenFailure ? undefined : raw;
			// Answers about this one item, not failures.
			if (status !== undefined && status >= 400 && status < 500 && ONE_ITEM.test(path)) {
				this.ok();
				throw new RequestFailed(err, status, status === 404);
			}
			// The client says so itself, without a status: an HTTP error that only quotes such words is not it.
			if (raw === undefined && TOO_LARGE.test(message)) {
				this.ok();
				throw new RequestFailed(err, TOO_LARGE_STATUS);
			}
			// Garmin refused this request (bad range, no access, a path it does not know): no point retrying it now.
			if (status !== undefined && status >= 400 && status < 500) this.fail(err, status);
			// Server error, network failure or timeout: one retry.
			this.retried++;
			if (!isRetry) {
				await this.o.sleep(this.o.retryWaitMs);
				return this.send(path, call, true);
			}
			this.fail(err, status);
		}
	}
}

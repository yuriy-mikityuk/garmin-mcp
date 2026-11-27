// Small helpers shared by the archive modules. No dependencies beyond Node.
import { createHash } from "node:crypto";

export type Json = unknown;
export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** True for a real calendar date written as YYYY-MM-DD. */
export function isDay(s: unknown): s is string {
	if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDays(day: string, n: number): string {
	const d = new Date(`${day}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (positive when b is later). */
export function daysBetween(a: string, b: string): number {
	return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Every day from `start` to `end`, inclusive, oldest first. */
export function eachDay(start: string, end: string): string[] {
	const out: string[] = [];
	for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
	return out;
}

/**
 * The calendar date in `timeZone` (IANA name) at `now`. Garmin files data under
 * the user's local day, so "today" has to be the user's, not UTC's. An unknown
 * zone falls back to the computer's own.
 */
export function todayIn(timeZone: string | undefined, now: Date = new Date()): string {
	const format = (tz: string | undefined) =>
		new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
	try {
		return format(timeZone || undefined);
	} catch {
		return format(undefined);
	}
}

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

const rawJson = JSON as unknown as { rawJSON(text: string): unknown; isRawJSON(v: unknown): v is { rawJSON: string } };

/** For JSON.stringify: a whole number SQLite gave as a bigint is written with all its digits. */
export const bigIntsWhole = (_key: string, v: unknown): unknown =>
	typeof v === "bigint" ? (Number.isSafeInteger(Number(v)) ? Number(v) : rawJson.rawJSON(v.toString())) : v;

/** Text for one line of output: control characters (a line break, an escape) become a space. */
export const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

/**
 * How deep lists and objects are nested in a value: 0 for a plain value, 1 for a list of plain
 * values. Walked without recursion, so any depth can be measured.
 */
export function depthOf(v: unknown): number {
	let deepest = 0;
	const stack: [unknown, number][] = [[v, 0]];
	while (stack.length) {
		const [x, d] = stack.pop()!;
		if (x === null || typeof x !== "object" || isRawNumber(x)) {
			if (d > deepest) deepest = d;
			continue;
		}
		if (d + 1 > deepest) deepest = d + 1;
		for (const inner of Array.isArray(x) ? x : Object.values(x)) stack.push([inner, d + 1]);
	}
	return deepest;
}

/** True for a number kept as the text it was written in (see parseExact). */
export const isRawNumber = (v: unknown): v is { rawJSON: string } => rawJson.isRawJSON(v);

/**
 * JSON.parse that does not round. A whole number too large for a JavaScript number (Garmin writes
 * the two halves of a uuid as such) is kept as the digits it was written in, and JSON.stringify
 * and canonical() write those digits out again.
 */
export function parseExact(text: string): Json {
	return JSON.parse(text, ((_key: string, value: unknown, context?: { source?: string }) =>
		typeof value === "number" && !Number.isSafeInteger(value) && typeof context?.source === "string" && /^-?\d+$/.test(context.source) ? rawJson.rawJSON(context.source) : value) as (key: string, value: unknown) => unknown);
}

/** JSON with object keys sorted, so a hash of it does not change when the sender reorders fields. */
export function canonical(v: Json): string {
	if (isRawNumber(v)) return v.rawJSON;
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
	return JSON.stringify(v ?? null);
}

/** HTTP status carried by a Garmin client error, if any. */
export function statusOf(err: unknown): number | undefined {
	const s = isObj(err) ? err.status : undefined;
	return typeof s === "number" ? s : undefined;
}

/**
 * Makes a piece of error text safe for a log line: one line, and nothing after
 * the words that introduce a credential in an HTTP header. A runtime that
 * rejects a malformed header quotes the header's value in its error.
 */
const scrub = (s: string) => s.replace(/\b(Bearer|ApiKey)\b[\s\S]*/, "$1 (removed)").replace(/\s+/g, " ");

/** A short, payload-free description of an error for logs. */
export function describeError(err: unknown): string {
	if (!(err instanceof Error)) return scrub(String(err)).slice(0, 200);
	const status = statusOf(err);
	// Garmin's client puts up to 500 characters of the response body into the
	// message after "): ". Keep what comes before it: status and path only.
	const kept = err.message.split("): ")[0] ?? err.message;
	return `${err.name}${status ? ` HTTP ${status}` : ""}: ${scrub(kept).slice(0, 200)}${kept.length < err.message.length ? ")" : ""}`;
}

/** The names of an answer's top-level fields (never their values), for saying what an unexpected answer looked like. */
export function shapeOf(v: unknown): string {
	if (v === null || v === undefined) return "nothing";
	if (Array.isArray(v)) return `a list of ${v.length}`;
	if (!isObj(v)) return `a ${typeof v}`;
	const keys = Object.keys(v);
	return `an object with ${keys.length ? keys.slice(0, 12).join(", ") + (keys.length > 12 ? ", …" : "") : "no fields"}`;
}

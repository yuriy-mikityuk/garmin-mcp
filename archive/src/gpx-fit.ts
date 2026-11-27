// A GPX from the Strava app, sent to intervals.icu as a FIT activity file whose distance leaves out
// what was crossed during a pause.
//
// Why: the Strava app's GPX export has no pause marks, and intervals.icu measures a GPX point to point,
// so a pause during which the phone travelled (a car ride home, say) counts as a straight line, and a
// ride can come out several times as long as it was. intervals.icu ignores segment breaks in a GPX and keeps its own
// distance when one is sent with PUT (both tried on 2026-11-27), but it takes a FIT file's distance as
// it stands. Strava's own distance, from its activities.csv, tells how much of the file was paused.
//
// The FIT holds what the GPX holds (time, position, elevation, cadence) plus the distance, with a
// timer stop and start around each pause.

export interface GpxPoint {
	lat: number;
	lon: number;
	/** Unix milliseconds. */
	time: number;
	ele?: number;
	cad?: number;
}

/** The track points of a GPX, or undefined when one lacks a position or a time. */
export function gpxPoints(gpx: string): GpxPoint[] | undefined {
	const points: GpxPoint[] = [];
	for (const m of gpx.matchAll(/<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/g)) {
		const inner = m[2]!;
		const p: GpxPoint = {
			lat: Number(m[1]!.match(/\blat="([^"]+)"/)?.[1]),
			lon: Number(m[1]!.match(/\blon="([^"]+)"/)?.[1]),
			time: Date.parse(inner.match(/<time>([^<]+)<\/time>/)?.[1] ?? ""),
		};
		const ele = Number(inner.match(/<ele>([^<]+)<\/ele>/)?.[1]);
		const cad = Number(inner.match(/<(?:\w+:)?cad>([^<]+)<\/(?:\w+:)?cad>/)?.[1]);
		if (Number.isFinite(ele)) p.ele = ele;
		if (Number.isFinite(cad)) p.cad = cad;
		if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || !Number.isFinite(p.time)) return undefined;
		points.push(p);
	}
	return points;
}

const EARTH_M = 6371008.8;
export function metres(a: GpxPoint, b: GpxPoint): number {
	const r = Math.PI / 180;
	const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
	return 2 * EARTH_M * Math.asin(Math.sqrt(h));
}

/**
 * The points that come right after a pause, found by Strava's distance. When the file is more than
 * 200 m longer than Strava says, steps of 100 m or more taken across a gap of more than 30 seconds are
 * cut, longest first, until the file is within 1% (or 200 m) of Strava's distance, and never below it.
 * A step Strava did count (GPS lost while recording) is never cut that way. The small rest of the
 * difference is GPS jitter Strava smooths away and is left alone.
 */
export function findPauses(points: GpxPoint[], stravaMetres: number): Set<number> {
	const cut = new Set<number>();
	if (!(stravaMetres > 0) || points.length < 2) return cut;
	const steps = points.slice(1).map((p, i) => ({ after: i + 1, metres: metres(points[i]!, p), seconds: (p.time - points[i]!.time) / 1000 }));
	let rest = steps.reduce((sum, s) => sum + s.metres, 0);
	if (!(rest - stravaMetres > 200)) return cut;
	for (const s of steps.filter((s) => s.seconds > 30 && s.metres >= 100).sort((a, b) => b.metres - a.metres)) {
		if (rest - stravaMetres <= Math.max(200, stravaMetres / 100)) break;
		if (rest - s.metres < stravaMetres) continue;
		rest -= s.metres;
		cut.add(s.after);
	}
	return cut;
}

// ---- FIT ------------------------------------------------------------------------------------------

const FIT_EPOCH_S = 631065600;
const CRC_TABLE = [0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400];

/** The FIT checksum (CRC-16 as the FIT protocol defines it). */
export function fitCrc(bytes: Uint8Array, crc = 0): number {
	for (const byte of bytes) {
		let tmp = CRC_TABLE[crc & 0xf]!;
		crc = ((crc >> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[byte & 0xf]!;
		tmp = CRC_TABLE[crc & 0xf]!;
		crc = ((crc >> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[(byte >> 4) & 0xf]!;
	}
	return crc;
}

type Kind = "enum" | "u8" | "u16" | "s32" | "u32";
const KINDS: Record<Kind, { base: number; size: number; invalid: number }> = {
	enum: { base: 0x00, size: 1, invalid: 0xff },
	u8: { base: 0x02, size: 1, invalid: 0xff },
	u16: { base: 0x84, size: 2, invalid: 0xffff },
	s32: { base: 0x85, size: 4, invalid: 0x7fffffff },
	u32: { base: 0x86, size: 4, invalid: 0xffffffff },
};

class FitWriter {
	private parts: Buffer[] = [];
	private defined = new Map<number, Kind[]>();

	define(local: number, global: number, fields: [number, Kind][]): void {
		const b = Buffer.alloc(6 + fields.length * 3);
		b[0] = 0x40 | local;
		b[2] = 0; // little-endian
		b.writeUInt16LE(global, 3);
		b[5] = fields.length;
		fields.forEach(([num, kind], i) => {
			b[6 + i * 3] = num;
			b[7 + i * 3] = KINDS[kind].size;
			b[8 + i * 3] = KINDS[kind].base;
		});
		this.parts.push(b);
		this.defined.set(local, fields.map(([, kind]) => kind));
	}

	data(local: number, values: (number | undefined)[]): void {
		const kinds = this.defined.get(local)!;
		const b = Buffer.alloc(1 + kinds.reduce((n, k) => n + KINDS[k].size, 0));
		b[0] = local;
		let at = 1;
		kinds.forEach((kind, i) => {
			const v = values[i];
			const n = v === undefined || !Number.isFinite(v) ? KINDS[kind].invalid : Math.round(v);
			if (kind === "enum" || kind === "u8") b.writeUInt8(Math.min(Math.max(n, 0), 0xff), at);
			else if (kind === "u16") b.writeUInt16LE(Math.min(Math.max(n, 0), 0xffff), at);
			else if (kind === "s32") b.writeInt32LE(n, at);
			else b.writeUInt32LE(Math.min(Math.max(n, 0), 0xffffffff), at);
			at += KINDS[kind].size;
		});
		this.parts.push(b);
	}

	file(): Buffer {
		const body = Buffer.concat(this.parts);
		const header = Buffer.alloc(14);
		header[0] = 14;
		header[1] = 0x20;
		header.writeUInt16LE(2132, 2);
		header.writeUInt32LE(body.length, 4);
		header.write(".FIT", 8, "latin1");
		header.writeUInt16LE(fitCrc(header.subarray(0, 12)), 12);
		const crc = Buffer.alloc(2);
		crc.writeUInt16LE(fitCrc(body, fitCrc(header)));
		return Buffer.concat([header, body, crc]);
	}
}

/** FIT sport numbers for intervals.icu's activity types; the type is set again after the upload anyway. */
export const FIT_SPORT: Record<string, number> = { Ride: 2, Run: 1, Hike: 17, Walk: 11, Swim: 5 };

/** The points as a FIT activity, with the distance not counting the steps into the points in `pauses`. */
export function fitFromPoints(points: GpxPoint[], pauses: Set<number>, sport: number): Buffer {
	const s = (ms: number) => Math.round(ms / 1000) - FIT_EPOCH_S;
	const semi = (deg: number) => Math.round((deg * 2 ** 31) / 180);
	const first = points[0]!;
	const last = points.at(-1)!;
	const w = new FitWriter();
	w.define(0, 0, [[0, "enum"], [1, "u16"], [2, "u16"], [4, "u32"]]); // file_id: type, manufacturer, product, time_created
	w.data(0, [4, 255, 0, s(first.time)]); // an activity file from a development tool
	w.define(1, 21, [[253, "u32"], [0, "enum"], [1, "enum"]]); // event: timestamp, event, event_type
	w.define(2, 20, [[253, "u32"], [0, "s32"], [1, "s32"], [2, "u16"], [4, "u8"], [5, "u32"]]); // record
	const TIMER = 0;
	const START = 0;
	const STOP_ALL = 4;
	w.data(1, [s(first.time), TIMER, START]);
	let distance = 0;
	let paused = 0;
	points.forEach((p, i) => {
		if (i > 0) {
			const prev = points[i - 1]!;
			if (pauses.has(i)) {
				w.data(1, [s(prev.time), TIMER, STOP_ALL]);
				w.data(1, [s(p.time), TIMER, START]);
				paused += Math.max(0, s(p.time) - s(prev.time));
			} else distance += metres(prev, p);
		}
		w.data(2, [s(p.time), semi(p.lat), semi(p.lon), p.ele === undefined ? undefined : (p.ele + 500) * 5, p.cad, distance * 100]);
	});
	w.data(1, [s(last.time), TIMER, STOP_ALL]);
	const elapsedMs = (s(last.time) - s(first.time)) * 1000;
	const timerMs = elapsedMs - paused * 1000;
	w.define(3, 19, [[253, "u32"], [2, "u32"], [7, "u32"], [8, "u32"], [9, "u32"], [0, "enum"], [1, "enum"], [25, "enum"]]); // lap
	w.data(3, [s(last.time), s(first.time), elapsedMs, timerMs, distance * 100, 9, 1, sport]);
	w.define(4, 18, [[253, "u32"], [2, "u32"], [7, "u32"], [8, "u32"], [9, "u32"], [5, "enum"], [6, "enum"], [0, "enum"], [1, "enum"], [25, "u16"], [26, "u16"]]); // session
	w.data(4, [s(last.time), s(first.time), elapsedMs, timerMs, distance * 100, sport, 0, 8, 1, 0, 1]);
	w.define(5, 34, [[253, "u32"], [0, "u32"], [1, "u16"], [2, "enum"], [3, "enum"], [4, "enum"]]); // activity
	w.data(5, [s(last.time), timerMs, 1, 0, 26, 1]);
	return w.file();
}

/**
 * The FIT to send instead of a GPX the Strava app wrote that crosses pauses, with how many; undefined
 * when the file is not from the Strava app or has no pause to cut, so it goes as it is.
 */
export function stravaAppFit(gpx: string, stravaMetres: number, sport: number): { fit: Buffer; pauses: number } | undefined {
	if (!/<gpx\b[^>]*creator="StravaGPX"/.test(gpx)) return undefined;
	const points = gpxPoints(gpx);
	if (!points || points.length < 2) return undefined;
	const pauses = findPauses(points, stravaMetres);
	if (!pauses.size) return undefined;
	return { fit: fitFromPoints(points, pauses, sport), pauses: pauses.size };
}

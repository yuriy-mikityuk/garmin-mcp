// The small readers the import is built on, each on its own: the zip reader, the JSON reader that
// keeps large whole numbers as written, Strava's CSV and dates and activity types, the clock of a
// time zone, a FIT file's first message, the account's address taken out of names, and the kind
// and the records of a file of Garmin's export. Nothing here opens an archive.
//
// The exports as they really arrive decide what is tried: Garmin's zip writes every entry with a
// data descriptor, Strava's mixes stored and deflated entries and gives its two headers extra
// fields of different lengths, Strava's CSV writes an empty text as "", the watch's FIT files
// put the type last and come in both byte orders, and Garmin writes the halves of an activity's
// uuid as whole numbers of 19 digits and the account's address in front of many file names.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants, crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { IMPORT_VIEWS } from "../src/imports-schema.ts";
import { fitFileId, garminKind, garminRecords, localText, parseCsv, parseStravaDate, stravaSport, withoutAddress } from "../src/imports.ts";
import { canonical, isRawNumber, parseExact, sha256 } from "../src/util.ts";
import { readZip, ZipError } from "../src/zip.ts";
import { makeZip } from "./export-kit.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const HERE = dirname(fileURLToPath(import.meta.url));

// ---- a zip writer that can write what real zips have ---------------------------

interface Part {
	name: string;
	data?: string | Uint8Array;
	/** 8 deflated (the default), 0 stored. Any other number is written as it is, over the plain bytes. */
	method?: number;
	/** General purpose flags; 0x0800 (names are UTF-8) unless given. Bit 3 is added for a descriptor. */
	flags?: number;
	/** Sizes and checksum zero in the local header and the true ones after the data, as a writer that streams does it. */
	descriptor?: "signed" | "bare";
	/** Bytes of extra field after the name in the local header, and in the directory. */
	localExtra?: number;
	dirExtra?: number;
	/** The entry's own comment in the directory. */
	comment?: string;
	/** Written as the entry's packed bytes as they stand, instead of `data` packed the way `method` says. The checksum is still that of `data`. */
	packed?: Uint8Array;
	/** The unpacked size the zip gives for the entry, wherever it gives one, instead of the length of `data`. */
	declared?: number;
}

interface Built {
	zip: Buffer;
	/** Where each part's directory entry, local header and data begin, and where the end record is. */
	dir: number[];
	local: number[];
	data: number[];
	end: number;
}

interface ZipOptions {
	/** The comment after the end record. */
	comment?: string | Uint8Array;
	/** The number of entries the end record gives, instead of how many there are. It has 16 bits: without this, a larger number wraps, as in a zip written without zip64. */
	count?: number;
	/** Every place is counted as if the zip began this many bytes into the file: for a zip that follows other bytes. The places in the result are places in that file. */
	base?: number;
	/** Bytes after the last entry of the directory that the end record counts as part of the directory. */
	directoryTail?: Uint8Array;
}

function buildZip(parts: Part[], o: ZipOptions = {}): Built {
	const chunks: Buffer[] = [];
	const directory: Buffer[] = [];
	const built: Built = { zip: Buffer.alloc(0), dir: [], local: [], data: [], end: 0 };
	const base = o.base ?? 0;
	let offset = 0;
	let dirOffset = 0;
	for (const p of parts) {
		const plain = Buffer.from(p.data ?? "");
		const method = p.method ?? 8;
		const packed = p.packed ? Buffer.from(p.packed) : method === 8 ? deflateRawSync(plain) : plain;
		const size = p.declared ?? plain.length;
		const flags = (p.flags ?? 0x0800) | (p.descriptor ? 8 : 0);
		const name = Buffer.from(p.name, "utf8");
		const sum = crc32(plain);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		if (!p.descriptor) {
			local.writeUInt32LE(sum, 14);
			local.writeUInt32LE(packed.length, 18);
			local.writeUInt32LE(size, 22);
		}
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(p.localExtra ?? 0, 28);
		const after = Buffer.alloc(p.descriptor ? 12 : 0);
		if (p.descriptor) {
			after.writeUInt32LE(sum, 0);
			after.writeUInt32LE(packed.length, 4);
			after.writeUInt32LE(size, 8);
		}
		const sign = Buffer.alloc(p.descriptor === "signed" ? 4 : 0);
		if (p.descriptor === "signed") sign.writeUInt32LE(0x08074b50, 0);
		// The filler of an extra field is text no reader should take for anything.
		const entryBytes = [local, name, Buffer.alloc(p.localExtra ?? 0, "x"), packed, sign, after];
		built.local.push(base + offset);
		built.data.push(base + offset + 30 + name.length + (p.localExtra ?? 0));
		chunks.push(...entryBytes);

		const comment = Buffer.from(p.comment ?? "", "utf8");
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		entry.writeUInt16LE(20, 6);
		entry.writeUInt16LE(flags, 8);
		entry.writeUInt16LE(method, 10);
		entry.writeUInt32LE(sum, 16);
		entry.writeUInt32LE(packed.length, 20);
		entry.writeUInt32LE(size, 24);
		entry.writeUInt16LE(name.length, 28);
		entry.writeUInt16LE(p.dirExtra ?? 0, 30);
		entry.writeUInt16LE(comment.length, 32);
		entry.writeUInt32LE(base + offset, 42);
		built.dir.push(dirOffset);
		const dirBytes = [entry, name, Buffer.alloc(p.dirExtra ?? 0, "y"), comment];
		directory.push(...dirBytes);
		dirOffset += dirBytes.reduce((n, b) => n + b.length, 0);
		offset += entryBytes.reduce((n, b) => n + b.length, 0);
	}
	const tail = Buffer.from(o.directoryTail ?? "");
	const comment = Buffer.from(o.comment ?? "");
	const count = (o.count ?? parts.length) & 0xffff;
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(count, 8);
	end.writeUInt16LE(count, 10);
	end.writeUInt32LE(dirOffset + tail.length, 12);
	end.writeUInt32LE(base + offset, 16);
	end.writeUInt16LE(comment.length, 20);
	built.dir = built.dir.map((at) => at + base + offset);
	built.end = base + offset + dirOffset + tail.length;
	built.zip = Buffer.concat([...chunks, ...directory, tail, end, comment]);
	return built;
}

/** A copy of the zip with one number of it written over. */
function patched(b: Built, at: number, value: number, bytes: 1 | 2 | 4 = 4): Buffer {
	const zip = Buffer.from(b.zip);
	if (bytes === 1) zip.writeUInt8(value, at);
	else if (bytes === 2) zip.writeUInt16LE(value, at);
	else zip.writeUInt32LE(value >>> 0, at);
	return zip;
}

/** Everything the reader gives for a zip: name, declared size and content of each entry. */
const contents = (zip: Buffer) => readZip(zip).map((e) => [e.name, e.size, e.read().toString("utf8")]);

/** The call is refused by the zip reader itself, in exactly these words. */
function refused(what: string, call: () => unknown, message: string) {
	assert.throws(
		call,
		(err: unknown) => {
			assert.ok(err instanceof ZipError, `${what}: a ${(err as Error)?.constructor?.name} was thrown (${(err as Error)?.message}), not a ZipError`);
			assert.equal(err.name, "ZipError", what);
			assert.equal(err.message, message, what);
			return true;
		},
		what,
	);
}

const ZIP64 = "this zip is in the zip64 format, which is not supported";
const NO_DIRECTORY = "damaged zip: its directory cannot be read";
const DIRECTORY_SHORT = "damaged zip: its directory does not hold the number of entries its end record says";
/** What the reader says of an entry whose packed data holds more than the zip gives as its size. */
const tooMuch = (name: string, declared: number) => `damaged zip: ${name} unpacks to more than the ${declared} bytes its directory declares`;

/** Two files, the first stored and the second deflated, to damage in the tests below. */
const pair = () =>
	buildZip([
		{ name: "one.txt", data: "the content of one", method: 0 },
		{ name: "two.txt", data: "two two two two two two two two two two" },
	]);

/** Bytes that do not pack: the same ones every time. */
const noise = (length: number) => Buffer.from(Array.from({ length }, (_, i) => (i * 7919 + ((i * i) >> 3)) % 256));

/** The 22 bytes of the end record of a zip without entries, with what it gives as the length of its comment. */
function emptyEndRecord(commentLength: number): Buffer {
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(commentLength, 20);
	return end;
}

/**
 * Packed bytes zlib cannot unpack: one stream for each thing its inflate says about bad data, and
 * three that stop before their end. They were put together bit by bit from the format (RFC 1951);
 * the test asks zlib itself about each before it asks the zip reader.
 */
const UNPACKABLE: [zlibSays: string, hex: string, what: string][] = [
	["invalid block type", "0700", "a block of the one type that does not exist"],
	["invalid stored block lengths", "01050000000102030405", "a stored block whose length and its complement disagree"],
	["too many length or distance symbols", "fd00000000", "a block that announces 288 length codes"],
	["invalid code lengths set", "05e093244992244992000000", "nineteen code length codes of one bit each"],
	["invalid bit length repeat", "050002240000", "'the same length again' as the very first length"],
	["invalid code -- missing end-of-block", "050080e47f1b0000", "codes with none for the end of the block"],
	["invalid literal/lengths set", "05c0810c000000c0a0fca93f0000", "literal codes of one bit and of two and no more"],
	["invalid distances set", "05c1810000000080207feb1a0000", "distance codes of one bit and of two and no more"],
	["invalid literal/length code", "1b030000", "symbol 286 of the fixed codes, which stands for nothing"],
	["invalid distance code", "033e0000", "distance 30 of the fixed codes, which stands for nothing"],
	["invalid distance too far back", "0302000000", "a copy of bytes from before the first byte"],
	["unexpected end of file", "2b29cf5728", "a sound stream that stops half way"],
	["unexpected end of file", "4a4c4a5648846000000000ffff", "a sound stream whose last block does not say it is the last"],
	["unexpected end of file", "", "no bytes at all"],
];

/** A megabyte of zeros as deflate packs it: about a kilobyte that ends on a whole byte and is not yet the end of a stream. */
const MEGABYTE_PACKED = deflateRawSync(Buffer.alloc(1 << 20), { finishFlush: constants.Z_SYNC_FLUSH });
/** The block that holds nothing and ends a stream. */
const LAST_BLOCK = Buffer.from([0x03, 0x00]);
/** Packed bytes that unpack to this many megabytes of zeros, and then `then`: the end of the stream unless given. */
const packedZeros = (megabytes: number, then: Uint8Array = LAST_BLOCK) => Buffer.concat([...Array.from({ length: megabytes }, () => MEGABYTE_PACKED), then]);

describe("the zip reader on zips written the way the exports are", () => {
	it("an entry written with a data descriptor is read by the sizes in the directory, the local header's being zero", () => {
		// Garmin's export: every entry, and every watch file in its inner zips, is written like this.
		for (const descriptor of ["signed", "bare"] as const) {
			const b = buildZip([
				{ name: "DI_CONNECT/", descriptor },
				{ name: "DI_CONNECT/first.json", data: '[{"calendarDate":"2026-03-01"}]', descriptor },
				{ name: "DI_CONNECT/nothing.json", data: "", descriptor },
				{ name: "DI_CONNECT/second.json", data: "second ".repeat(40), descriptor },
				{ name: "DI_CONNECT/stored.bin", data: "kept as it is", descriptor, method: 0 },
			]);
			// The writer did what it says: nothing in the local header says how long the entry is.
			assert.deepEqual([b.zip.readUInt32LE(b.local[1]! + 14), b.zip.readUInt32LE(b.local[1]! + 18), b.zip.readUInt32LE(b.local[1]! + 22)], [0, 0, 0]);
			assert.equal(b.zip.readUInt16LE(b.local[1]! + 6) & 8, 8);
			assert.deepEqual(
				contents(b.zip),
				[
					["DI_CONNECT/first.json", 31, '[{"calendarDate":"2026-03-01"}]'],
					["DI_CONNECT/nothing.json", 0, ""],
					["DI_CONNECT/second.json", 280, "second ".repeat(40)],
					["DI_CONNECT/stored.bin", 13, "kept as it is"],
				],
				descriptor,
			);
		}
	});

	it("stored and deflated entries live in one zip, and the local header's extra field has its own length", () => {
		// Strava's archive: 171 stored and 1091 deflated entries, and in every one of them the extra
		// field after the name is longer in the local header than in the directory.
		const b = buildZip([
			{ name: "activities.csv", data: "id,date\n1,today\n".repeat(20), flags: 0, localExtra: 28, dirExtra: 24 },
			{ name: "activities/1.fit.gz", data: new Uint8Array([0x1f, 0x8b, 8, 0, 255, 254]), method: 0, flags: 0, localExtra: 28, dirExtra: 24 },
			{ name: "media/", method: 0, flags: 0, localExtra: 28, dirExtra: 24 },
			{ name: "media/1.jpg", data: "not a picture", method: 0, flags: 0, localExtra: 9, dirExtra: 0, comment: "a comment of the entry's own" },
			{ name: "bikes.csv", data: "name\nGravel\n", flags: 0, localExtra: 0, dirExtra: 13 },
		]);
		const entries = readZip(b.zip);
		assert.deepEqual(entries.map((e) => [e.name, e.size]), [["activities.csv", 320], ["activities/1.fit.gz", 6], ["media/1.jpg", 13], ["bikes.csv", 12]]);
		assert.equal(entries[0]!.read().toString(), "id,date\n1,today\n".repeat(20));
		assert.deepEqual([...entries[1]!.read()], [0x1f, 0x8b, 8, 0, 255, 254]);
		assert.equal(entries[2]!.read().toString(), "not a picture");
		assert.equal(entries[3]!.read().toString(), "name\nGravel\n");
	});

	it("the end record is found before a zip comment of any length", () => {
		const parts: Part[] = [{ name: "one.txt", data: "one" }, { name: "two.txt", data: "two", method: 0 }];
		const expected = [["one.txt", 3, "one"], ["two.txt", 3, "two"]];
		for (const comment of ["x", "made by a program that signs its work", "c".repeat(1000), "z".repeat(0xffff)]) {
			const b = buildZip(parts, { comment });
			assert.equal(b.zip.length, b.end + 22 + comment.length);
			assert.deepEqual(contents(b.zip), expected, `a comment of ${comment.length} bytes`);
		}
		// One byte more than a comment can be: what follows the end record is not a comment then.
		const tooLong = Buffer.concat([buildZip(parts).zip, Buffer.alloc(0x10000, "z")]);
		refused("more after the end record than a comment can hold", () => readZip(tooLong), "not a zip file");
	});

	it("a comment may hold any bytes, also the four that mark an end record", () => {
		const comment = Buffer.concat([Buffer.from("see PK"), Buffer.from([5, 6]), Buffer.from(" in the zip format for what this file is made of")]);
		assert.deepEqual(contents(buildZip([{ name: "one.txt", data: "one" }], { comment }).zip), [["one.txt", 3, "one"]]);
		// Wherever in the comment they stand, and however often.
		const parts: Part[] = [{ name: "one.txt", data: "one" }, { name: "two.txt", data: "two", method: 0 }];
		const expected = [["one.txt", 3, "one"], ["two.txt", 3, "two"]];
		const mark = Buffer.from([0x50, 0x4b, 5, 6]);
		const text = Buffer.from("thirty bytes of comment, or so");
		const comments: [string, Buffer][] = [
			["the four bytes and nothing else", mark],
			["the four bytes first", Buffer.concat([mark, text])],
			["the four bytes last", Buffer.concat([text, mark])],
			["the four bytes where an end record without a comment would begin, 22 bytes before the end of the file", Buffer.concat([text, mark, Buffer.alloc(18, "c")])],
			["the four bytes three times", Buffer.concat([mark, text, mark, text, mark])],
			// A whole end record in the comment is not the zip's when its own comment does not end the file.
			["an end record that says 'no comment', and more comment after it", Buffer.concat([text, emptyEndRecord(0), text])],
			["an end record that gives one byte of comment fewer than follows it", Buffer.concat([text, emptyEndRecord(text.length - 1), text])],
			["an end record that gives one byte of comment more than follows it", Buffer.concat([text, emptyEndRecord(text.length + 1), text])],
			["an end record that gives far more comment than follows it", Buffer.concat([emptyEndRecord(0xffff), text])],
		];
		for (const [what, bytes] of comments) assert.deepEqual(contents(buildZip(parts, { comment: bytes }).zip), expected, what);
	});

	it("bytes after the zip do not hide its end record, whether the zip has a comment or not", () => {
		// A download with a line break or a signature added to it: no end record ends the file then, and the last one in it is the zip's.
		const parts: Part[] = [{ name: "one.txt", data: "one" }, { name: "two.txt", data: "two", method: 0 }];
		const expected = [["one.txt", 3, "one"], ["two.txt", 3, "two"]];
		for (const comment of ["", "made by a program that signs its work"]) {
			const zip = buildZip(parts, { comment }).zip;
			assert.deepEqual(contents(zip), expected);
			for (const more of [Buffer.from("\n"), Buffer.alloc(1), Buffer.from("-- end of download --\r\n"), Buffer.alloc(512), Buffer.alloc(0xffff - comment.length, "z")]) {
				assert.deepEqual(contents(Buffer.concat([zip, more])), expected, `a comment of ${comment.length} bytes and then ${more.length} more`);
			}
			// Further from the end than a comment can reach, no end record is looked for.
			refused(`a comment of ${comment.length} bytes and one byte more after it than a comment could be`, () => readZip(Buffer.concat([zip, Buffer.alloc(0x10000 - comment.length, "z")])), "not a zip file");
		}
	});

	it("of two end records the one nearest the end of the file is the zip's", () => {
		const first: Part[] = [{ name: "old.txt", data: "an older zip" }];
		const second: Part[] = [{ name: "one.txt", data: "one" }, { name: "two.txt", data: "two", method: 0 }];
		const expected = [["one.txt", 3, "one"], ["two.txt", 3, "two"]];
		// A zip after another one, its places counted from the start of the file, as when a zip is added to.
		const a = buildZip(first);
		const b = buildZip(second, { base: a.zip.length });
		assert.deepEqual(contents(a.zip), [["old.txt", 12, "an older zip"]], "the first by itself");
		assert.deepEqual(contents(Buffer.concat([a.zip, b.zip])), expected);
		const program = Buffer.from('#!/bin/sh\nexec unzip "$0"\n');
		assert.deepEqual(contents(Buffer.concat([program, buildZip(second, { base: program.length }).zip])), expected, "a zip after a program that unpacks it");
		// The same bytes, the first zip's end record now giving all that follows as its comment: both
		// records end the file. Other readers (unzip, Python's zipfile) take the last one, and so does this one.
		const within = buildZip(first, { comment: b.zip }).zip;
		assert.equal(within.length, a.zip.length + b.zip.length);
		assert.equal(within.readUInt16LE(a.end + 20), b.zip.length, "the first end record's comment is the whole second zip");
		assert.deepEqual(contents(within), expected);

		// The content of an entry may hold an end record too. The zip's own comes after it.
		const holding = (commentLength: number) => buildZip([{ name: "one.bin", data: Buffer.concat([Buffer.from("before "), emptyEndRecord(commentLength), Buffer.from(" after")]), method: 0 }]);
		const plain = holding(0);
		assert.equal(readZip(plain.zip)[0]!.read().length, 35);
		// With bytes after the zip neither record ends the file: the last one found is taken, not the first.
		assert.equal(readZip(Buffer.concat([plain.zip, Buffer.from("\r\n")]))[0]!.read().length, 35);
		// And when the one in the entry gives a comment that would end the file exactly, the zip's own, which ends it too, is the later one.
		const at = plain.data[0]! + 7;
		const reaching = holding(plain.zip.length - at - 22);
		assert.equal(reaching.zip.readUInt32LE(at), 0x06054b50);
		assert.equal(at + 22 + reaching.zip.readUInt16LE(at + 20), reaching.zip.length, "the record inside the entry reaches the end of the file with its comment");
		assert.equal(readZip(reaching.zip)[0]!.read().length, 35);
	});

	it("a sound zip is read whatever its make: data descriptors, extra fields of either length, comments, stored and deflated, in every mix", () => {
		const text = (i: number) => `file number ${i} `.repeat(i * 3);
		const mark = Buffer.from([0x50, 0x4b, 5, 6]);
		let zips = 0;
		for (const descriptor of [undefined, "signed", "bare"] as const) {
			for (const comment of [Buffer.alloc(0), Buffer.from("a comment"), Buffer.concat([Buffer.from("with "), mark, Buffer.from(" in it")])]) {
				for (const [localExtra, dirExtra] of [[0, 0], [28, 24], [9, 0], [0, 13]] as const) {
					// Six entries: a folder among them, an empty file, stored and deflated by turns, names with the UTF-8 flag and without, one with a comment of its own.
					const parts: Part[] = Array.from({ length: 6 }, (_, i) => ({
						name: i === 3 ? "folder/" : `folder/${i}.txt`,
						data: i === 3 ? "" : text(i),
						method: i % 2 ? 0 : 8,
						flags: i % 3 ? 0 : 0x0800,
						descriptor,
						localExtra,
						dirExtra,
						comment: i === 4 ? "a comment of the entry's own" : undefined,
					}));
					const got = contents(buildZip(parts, { comment }).zip);
					assert.deepEqual(got, [0, 1, 2, 4, 5].map((i) => [`folder/${i}.txt`, text(i).length, text(i)]), `descriptor ${descriptor}, a comment of ${comment.length} bytes, extra fields of ${localExtra} and ${dirExtra} bytes`);
					zips++;
				}
			}
		}
		assert.equal(zips, 36);
	});

	it("an empty zip has no entries, and a zip of folders only has none either", () => {
		const empty = buildZip([]);
		assert.equal(empty.zip.length, 22);
		assert.deepEqual(readZip(empty.zip), []);
		assert.deepEqual(readZip(buildZip([], { comment: "nothing in here" }).zip), []);
		assert.deepEqual(readZip(buildZip([{ name: "a/", method: 0 }, { name: "a/b/" }]).zip), []);
	});

	it("an entry of zero bytes is a file with nothing in it, stored or deflated", () => {
		const b = buildZip([
			{ name: "empty-stored.txt", method: 0 },
			{ name: "empty-deflated.txt" },
			{ name: "after.txt", data: "after" },
			{ name: "empty-last.txt", method: 0 },
		]);
		// Deflating nothing still writes two bytes, storing nothing writes none.
		assert.deepEqual([b.zip.readUInt32LE(b.dir[0]! + 20), b.zip.readUInt32LE(b.dir[1]! + 20)], [0, 2]);
		const entries = readZip(b.zip);
		assert.deepEqual(entries.map((e) => [e.name, e.size, e.read().length]), [["empty-stored.txt", 0, 0], ["empty-deflated.txt", 0, 0], ["after.txt", 5, 5], ["empty-last.txt", 0, 0]]);
		assert.ok(Buffer.isBuffer(entries[0]!.read()));
	});

	it("names are UTF-8 whatever their length in bytes, with or without the flag that says so", () => {
		const names = ["пути/три.txt", "写真/東京 2026.gpx", "run 🏃‍♀️ № 5.fit", "naïve café.json", "plain.txt"];
		for (const flags of [0x0800, 0]) {
			const b = buildZip(names.map((name, i) => ({ name, data: `content ${i}`, flags, method: i % 2 ? 0 : 8 })));
			assert.deepEqual(contents(b.zip), names.map((name, i) => [name, 9, `content ${i}`]));
		}
	});

	it("entries are read in any order and as often as wanted, and each reading is the caller's own copy", () => {
		const parts: Part[] = Array.from({ length: 6 }, (_, i) => ({ name: `${i}.txt`, data: `this is file number ${i} `.repeat(i + 1), method: i % 2 ? 0 : 8, descriptor: i % 3 ? undefined : ("signed" as const) }));
		const entries = readZip(buildZip(parts).zip);
		const text = (i: number) => `this is file number ${i} `.repeat(i + 1);
		for (const i of [5, 0, 3, 3, 1, 4, 2, 0, 5, 5, 1]) assert.equal(entries[i]!.read().toString(), text(i), `entry ${i}`);
		// Whoever got an entry's bytes may do with them what they like.
		for (const i of [1, 2]) {
			const first = entries[i]!.read();
			first.fill(0);
			assert.equal(entries[i]!.read().toString(), text(i), `entry ${i} after its first reading was overwritten`);
			assert.notEqual(entries[i]!.read(), entries[i]!.read());
		}
		// Listing the zip again gives the same entries; one listing does not use the zip up.
		const zip = buildZip(parts).zip;
		assert.deepEqual(contents(zip), contents(zip));
	});
});

describe("what the zip reader refuses, and in which words", () => {
	it("a zip in the zip64 format, by any of its marks: the count, the directory's place, an entry's sizes or place", () => {
		const b = pair();
		assert.equal(contents(b.zip).length, 2, "the zip is sound before it is marked");
		refused("0xffff entries", () => readZip(patched(b, b.end + 10, 0xffff, 2)), ZIP64);
		refused("the directory at 0xffffffff", () => readZip(patched(b, b.end + 16, 0xffffffff)), ZIP64);
		refused("a packed size of 0xffffffff", () => readZip(patched(b, b.dir[1]! + 20, 0xffffffff)), ZIP64);
		refused("a size of 0xffffffff", () => readZip(patched(b, b.dir[1]! + 24, 0xffffffff)), ZIP64);
		refused("a local header at 0xffffffff", () => readZip(patched(b, b.dir[0]! + 42, 0xffffffff)), ZIP64);
		// An empty zip64 zip says so in its count alone.
		refused("0xffff entries and no directory", () => readZip(patched(buildZip([]), 10, 0xffff, 2)), ZIP64);
	});

	it("an encrypted entry, when it is read; the others of the zip are read as ever", () => {
		const b = buildZip([{ name: "secret.txt", data: "cannot be read without the password", flags: 0x0801, method: 0 }, { name: "open.txt", data: "open" }, { name: "secret-too.bin", data: "x".repeat(50), flags: 0x0801 }]);
		const entries = readZip(b.zip);
		assert.deepEqual(entries.map((e) => e.name), ["secret.txt", "open.txt", "secret-too.bin"]);
		refused("a stored one", () => entries[0]!.read(), "secret.txt is encrypted");
		refused("a deflated one", () => entries[2]!.read(), "secret-too.bin is encrypted");
		assert.equal(entries[1]!.read().toString(), "open");
	});

	it("an entry packed in a way other than stored or deflated, with the number of the method", () => {
		for (const method of [1, 9, 12, 14, 93, 99]) {
			const b = buildZip([{ name: "packed/other.bin", data: "bytes in some other packing", method }, { name: "plain.txt", data: "plain", method: 0 }]);
			const entries = readZip(b.zip);
			refused(`method ${method}`, () => entries[0]!.read(), `packed/other.bin: compression method ${method} is not supported`);
			assert.equal(entries[1]!.read().toString(), "plain");
		}
	});

	it("a directory that is not where or what the end record says", () => {
		const b = pair();
		refused("the second entry's signature", () => readZip(patched(b, b.dir[1]!, 0x02014b51)), NO_DIRECTORY);
		refused("the first entry's signature", () => readZip(patched(b, b.dir[0]!, 0x04034b50)), NO_DIRECTORY);
		refused("one entry more than there is", () => readZip(patched(b, b.end + 10, 3, 2)), NO_DIRECTORY);
		refused("a directory said to begin past the end", () => readZip(patched(b, b.end + 16, b.zip.length + 100)), NO_DIRECTORY);
		refused("a directory said to begin in the end record", () => readZip(patched(b, b.end + 16, b.end + 4)), NO_DIRECTORY);
		refused("a directory said to begin at a local header", () => readZip(patched(b, b.end + 16, 0)), NO_DIRECTORY);
		// With a comment long enough to hold an entry, one entry too many runs into the end record.
		const c = buildZip([{ name: "one.txt", data: "one" }], { comment: "c".repeat(80) });
		refused("one entry more than there is, before a comment", () => readZip(patched(c, c.end + 10, 2, 2)), NO_DIRECTORY);
	});

	it("an entry whose local header is not where the directory says", () => {
		const b = pair();
		const second = (zip: Buffer) => readZip(zip)[1]!;
		refused("another signature", () => second(patched(b, b.local[1]!, 0x04034b51)).read(), "damaged zip: two.txt cannot be found");
		refused("a place past the end", () => second(patched(b, b.dir[1]! + 42, b.zip.length + 5)).read(), "damaged zip: two.txt cannot be found");
		refused("a place too near the end for a header", () => second(patched(b, b.dir[1]! + 42, b.zip.length - 29)).read(), "damaged zip: two.txt cannot be found");
		refused("a place in the directory", () => second(patched(b, b.dir[1]! + 42, b.dir[0]!)).read(), "damaged zip: two.txt cannot be found");
		refused("a place inside the other entry's content", () => second(patched(b, b.dir[1]! + 42, b.data[0]! + 2)).read(), "damaged zip: two.txt cannot be found");
		// The listing itself does not look at the entries, and the entry that is in order is read.
		const damaged = patched(b, b.local[1]!, 0);
		assert.deepEqual(readZip(damaged).map((e) => e.name), ["one.txt", "two.txt"]);
		assert.equal(readZip(damaged)[0]!.read().toString(), "the content of one");
	});

	it("an entry that is said to be longer than what is left of the file", () => {
		const b = pair();
		for (const [what, at] of [["the stored one", 0], ["the deflated one", 1]] as const) {
			const left = b.zip.length - b.data[at]!;
			const name = at ? "two.txt" : "one.txt";
			refused(`${what}, one byte past the end`, () => readZip(patched(b, b.dir[at]! + 20, left + 1))[at]!.read(), `damaged zip: ${name} is cut short`);
			refused(`${what}, far past the end`, () => readZip(patched(b, b.dir[at]! + 20, 0x7fffffff))[at]!.read(), `damaged zip: ${name} is cut short`);
		}
		// A header at the very end whose name is said to be longer than the file.
		const tail = buildZip([{ name: "one.txt", data: "one", method: 0 }]);
		refused("a name longer than the file", () => readZip(patched(tail, tail.local[0]! + 26, 0xfff0, 2))[0]!.read(), "damaged zip: one.txt is cut short");
	});

	it("content that is not what the directory's checksum or size says, stored or deflated", () => {
		const b = pair();
		for (const [at, name] of [[0, "one.txt"], [1, "two.txt"]] as const) {
			const message = `damaged zip: ${name} does not match its checksum`;
			const sum = b.zip.readUInt32LE(b.dir[at]! + 16);
			const size = b.zip.readUInt32LE(b.dir[at]! + 24);
			refused(`${name}: another checksum`, () => readZip(patched(b, b.dir[at]! + 16, sum ^ 1))[at]!.read(), message);
			refused(`${name}: a checksum of zero`, () => readZip(patched(b, b.dir[at]! + 16, 0))[at]!.read(), message);
			refused(`${name}: said to be one byte longer`, () => readZip(patched(b, b.dir[at]! + 24, size + 1))[at]!.read(), message);
			// Said to be shorter than it is, a stored entry is not the bytes that were summed. A deflated
			// one is not unpacked beyond what it is said to hold, and the refusal says that.
			const shorter = (declared: number) => (at === 0 ? message : tooMuch(name, declared));
			refused(`${name}: said to be one byte shorter`, () => readZip(patched(b, b.dir[at]! + 24, size - 1))[at]!.read(), shorter(size - 1));
			refused(`${name}: said to be empty`, () => readZip(patched(b, b.dir[at]! + 24, 0))[at]!.read(), shorter(0));
			// The declared size is what the listing shows, right or wrong; only reading tells.
			assert.equal(readZip(patched(b, b.dir[at]! + 24, size + 1))[at]!.size, size + 1);
			assert.equal(readZip(patched(b, b.dir[at]! + 24, size - 1))[at]!.size, size - 1);
		}
		// A stored entry said to be one byte shorter in both of its sizes: the bytes are there, the sum is not theirs.
		const shorter = patched(b, b.dir[0]! + 20, 17);
		shorter.writeUInt32LE(17, b.dir[0]! + 24);
		refused("a stored entry one byte short", () => readZip(shorter)[0]!.read(), "damaged zip: one.txt does not match its checksum");
		// The checksum in the local header is not the one that counts (with a descriptor it is zero).
		assert.equal(readZip(patched(b, b.local[0]! + 14, 0))[0]!.read().toString(), "the content of one");
	});

	it("what is no zip at all: text, and anything shorter than an end record", () => {
		const end = buildZip([]).zip;
		for (let length = 0; length < 22; length++) refused(`the first ${length} bytes of an end record`, () => readZip(end.subarray(0, length)), "not a zip file");
		refused("text shorter than an end record", () => readZip(Buffer.from("PK")), "not a zip file");
		refused("the mark of an end record and nothing else", () => readZip(Buffer.from([0x50, 0x4b, 5, 6])), "not a zip file");
		refused("text", () => readZip(Buffer.from("<html><body>Your export is being prepared, come back later.</body></html>")), "not a zip file");
		refused("zeros", () => readZip(Buffer.alloc(4096)), "not a zip file");
		// A download that broke off: the entries are there, the directory and the end record are not.
		const b = pair();
		for (const length of [b.zip.length - 1, b.end + 21, b.end, b.dir[1]!, b.dir[0]!, b.data[1]! + 3, 1]) refused(`a zip cut after ${length} bytes`, () => readZip(b.zip.subarray(0, length)), "not a zip file");
	});

	/** Lists the zip and reads every entry; gives what was thrown that is not a ZipError, what the ZipErrors said, and what was read. */
	function attempt(zip: Buffer): { stray: string[]; said: string[]; read: string[] } {
		const out = { stray: [] as string[], said: [] as string[], read: [] as string[] };
		const note = (err: unknown) => {
			if (err instanceof ZipError) out.said.push(err.message);
			else out.stray.push(`${(err as Error)?.constructor?.name}: ${(err as Error)?.message}`);
		};
		try {
			for (const e of readZip(zip)) {
				try {
					out.read.push(e.read().toString("latin1"));
				} catch (err) {
					note(err);
				}
			}
		} catch (err) {
			note(err);
		}
		return out;
	}

	it("whatever byte of a zip of stored entries is damaged, and wherever it is cut, nothing but a ZipError comes out and no wrong content", () => {
		const parts: Part[] = [
			{ name: "a/", method: 0 },
			{ name: "a/one.txt", data: "one one one one one", method: 0, localExtra: 5, dirExtra: 3 },
			{ name: "two.bin", data: new Uint8Array([0, 1, 2, 255]), method: 0, descriptor: "signed" },
			{ name: "empty", method: 0, comment: "nothing" },
			{ name: "три.txt", data: "три", method: 0 },
		];
		for (const comment of ["", "a comment at the end"]) {
			const sound = buildZip(parts, { comment }).zip;
			const originals = attempt(sound).read;
			assert.equal(originals.length, 4);
			const problems: string[] = [];
			const check = (what: string, zip: Buffer) => {
				const got = attempt(zip);
				for (const stray of got.stray) problems.push(`${what}: ${stray}`);
				for (const content of got.read) if (!originals.includes(content)) problems.push(`${what}: read content the zip never held`);
			};
			for (let length = 0; length < sound.length; length++) check(`cut after ${length} bytes`, sound.subarray(0, length));
			for (let at = 0; at < sound.length; at++) {
				// (A method byte turned into 8 would make a stored entry a deflated one; that case is the next test's.)
				for (const value of [0x00, 0xff, sound[at]! ^ 0x01, sound[at]! ^ 0x80]) {
					if (value === sound[at]) continue;
					const zip = Buffer.from(sound);
					zip[at] = value;
					check(`byte ${at} set to ${value}`, zip);
				}
				for (const width of [2, 4]) {
					const zip = Buffer.from(sound);
					zip.fill(0xff, at, Math.min(zip.length, at + width));
					check(`${width} bytes of 0xff at ${at}`, zip);
				}
			}
			assert.deepEqual(problems.slice(0, 10), [], `${problems.length} problems`);
		}
	});

	/** What zlib itself says when asked to unpack these bytes; undefined when it unpacks them. */
	function zlibSays(packed: Uint8Array): string | undefined {
		try {
			inflateRawSync(packed);
			return undefined;
		} catch (err) {
			return (err as Error).message;
		}
	}
	/** The words of every kind of damage zlib names, as a pattern. */
	const ZLIB_WORDS = [...new Set(UNPACKABLE.map(([words]) => words))].map((words) => words.replace(/[/-]/g, "\\$&")).join("|");

	it("a deflated entry whose packed bytes are damaged is refused with a ZipError that names it", () => {
		const b = pair();
		const packed = b.zip.readUInt32LE(b.dir[1]! + 20);
		// The words are the zip reader's own, they say which entry it is, and they pass on what zlib said of the bytes.
		const cannot = (name: string, bytes: Uint8Array) => {
			const words = zlibSays(bytes);
			assert.ok(words, `zlib has nothing to say against the bytes of ${name}: this is no damage`);
			return `damaged zip: ${name} cannot be unpacked (${words})`;
		};
		const flipped = Buffer.from(b.zip);
		flipped.writeUInt8(flipped.readUInt8(b.data[1]!) ^ 0xff, b.data[1]!);
		refused("its first packed byte flipped", () => readZip(flipped)[1]!.read(), cannot("two.txt", flipped.subarray(b.data[1]!, b.data[1]! + packed)));
		refused("said to be packed into fewer bytes than it is", () => readZip(patched(b, b.dir[1]! + 20, packed - 3))[1]!.read(), "damaged zip: two.txt cannot be unpacked (unexpected end of file)");
		refused("a stored entry said to be deflated", () => readZip(patched(b, b.dir[0]! + 10, 8, 2))[0]!.read(), cannot("one.txt", Buffer.from("the content of one")));
		// And over every byte of the packed data: nothing but a ZipError that names the entry, whatever
		// zlib makes of the bytes, and never another content than the entry's.
		const stray: string[] = [];
		const said = new Set<string>();
		for (let at = b.data[1]!; at < b.data[1]! + packed; at++) {
			for (const value of [0x00, 0xff, b.zip[at]! ^ 0x01, b.zip[at]! ^ 0x80]) {
				if (value === b.zip[at]) continue;
				const zip = Buffer.from(b.zip);
				zip[at] = value;
				const got = attempt(zip);
				stray.push(...got.stray);
				// (A bit that is no part of the stream, the filling of its last byte, may change and change nothing.)
				if (got.read.length === 2 && got.read[1] === "two two two two two two two two two two") continue;
				assert.deepEqual(got.read, ["the content of one"], `byte ${at} set to ${value}: the damaged entry was read as something else`);
				assert.equal(got.said.length, 1);
				assert.match(got.said[0]!, new RegExp(`^damaged zip: two\\.txt (cannot be unpacked \\((${ZLIB_WORDS})\\)|does not match its checksum|unpacks to more than the 39 bytes its directory declares)$`), `byte ${at} set to ${value}`);
				said.add(got.said[0]!.replace(/ \(.*/, ""));
			}
		}
		assert.deepEqual([...new Set(stray)], []);
		// The damage was of more than one sort: bytes zlib refuses, and bytes it unpacks into something else.
		assert.ok(said.has("damaged zip: two.txt cannot be unpacked") && said.has("damaged zip: two.txt does not match its checksum"), [...said].join(" | "));
	});

	it("a deflated entry that cannot be unpacked is refused in the words zlib has for it, whichever kind of damage it is", () => {
		const kinds = new Set<string>();
		for (const [words, hex, what] of UNPACKABLE) {
			const packed = Buffer.from(hex, "hex");
			// zlib itself: these bytes are damage of this kind.
			assert.equal(zlibSays(packed), words, `${what}: zlib says something else about these bytes than when this test was written`);
			kinds.add(words);
			// Garmin's exports write every entry with a data descriptor, Strava's without.
			for (const descriptor of [undefined, "signed", "bare"] as const) {
				const b = buildZip([
					{ name: "one.txt", data: "the content of one", method: 0 },
					{ name: "DI_CONNECT/two.json", data: "two two two", packed, descriptor },
					{ name: "three.txt", data: "three" },
				]);
				// The listing does not unpack anything; only reading the entry tells.
				const entries = readZip(b.zip);
				assert.deepEqual(entries.map((e) => [e.name, e.size]), [["one.txt", 18], ["DI_CONNECT/two.json", 11], ["three.txt", 5]]);
				const message = `damaged zip: DI_CONNECT/two.json cannot be unpacked (${words})`;
				refused(what, () => entries[1]!.read(), message);
				refused(`${what}, asked a second time`, () => entries[1]!.read(), message);
				// The entries around it are read as ever.
				assert.equal(entries[0]!.read().toString(), "the content of one");
				assert.equal(entries[2]!.read().toString(), "three");
			}
		}
		// Eleven things zlib says about bad data, and one about data that stops.
		assert.equal(kinds.size, 12, [...kinds].join(" | "));
	});

	it("whatever byte of a zip with deflated entries is damaged, and wherever it is cut, nothing but a ZipError in the reader's own words comes out and no wrong content", () => {
		/** Every sentence the reader refuses with; a damaged name may be any bytes. */
		const SENTENCES = [
			/^not a zip file$/,
			/^this zip is in the zip64 format, which is not supported$/,
			/^damaged zip: its directory cannot be read$/,
			/^damaged zip: its directory does not hold the number of entries its end record says$/,
			/^[^]* is encrypted$/,
			/^damaged zip: [^]* cannot be found$/,
			/^damaged zip: [^]* is cut short$/,
			new RegExp(`^damaged zip: [^]* cannot be unpacked \\((${ZLIB_WORDS})\\)$`),
			/^damaged zip: [^]* unpacks to more than the \d+ bytes its directory declares$/,
			/^damaged zip: [^]* does not match its checksum$/,
			/^[^]*: compression method \d+ is not supported$/,
		];
		const parts: Part[] = [
			{ name: "a/", method: 0 },
			{ name: "a/one.json", data: '[{"calendarDate":"2026-03-01","steps":4321}]'.repeat(3), descriptor: "signed", localExtra: 4, dirExtra: 7 },
			{ name: "two.fit", data: noise(40), descriptor: "bare" },
			{ name: "empty.txt" },
			{ name: "stored.bin", data: "kept as it is", method: 0, comment: "plain" },
			{ name: "три.csv", data: "id,date\n1,today\n".repeat(4) },
		];
		const sound = buildZip(parts, { comment: "a comment at the end" }).zip;
		const originals = attempt(sound).read;
		assert.equal(originals.length, 5);
		const problems: string[] = [];
		const sentences = new Set<number>();
		const check = (what: string, zip: Buffer) => {
			const got = attempt(zip);
			for (const stray of got.stray) problems.push(`${what}: ${stray}`);
			for (const content of got.read) if (!originals.includes(content)) problems.push(`${what}: read content the zip never held`);
			for (const message of got.said) {
				const which = SENTENCES.findIndex((sentence) => sentence.test(message));
				if (which < 0) problems.push(`${what}: refused in words that are not the reader's: ${message}`);
				sentences.add(which);
			}
		};
		for (let length = 0; length < sound.length; length++) check(`cut after ${length} bytes`, sound.subarray(0, length));
		for (let at = 0; at < sound.length; at++) {
			for (const value of [0x00, 0xff, sound[at]! ^ 0x01, sound[at]! ^ 0x80]) {
				if (value === sound[at]) continue;
				const zip = Buffer.from(sound);
				zip[at] = value;
				check(`byte ${at} set to ${value}`, zip);
			}
			for (const width of [2, 4]) {
				const zip = Buffer.from(sound);
				zip.fill(0xff, at, Math.min(zip.length, at + width));
				check(`${width} bytes of 0xff at ${at}`, zip);
			}
		}
		assert.deepEqual(problems.slice(0, 10), [], `${problems.length} problems`);
		// The damage reached every sentence the reader has.
		assert.deepEqual([...sentences].sort((x, y) => x - y), SENTENCES.map((_, i) => i));
	});

	it("an entry whose packed data would unpack to far more than the directory declares is refused in words that say so, and its neighbours are read", () => {
		// Sixty-four megabytes of zeros in some sixty-six kilobytes, entered as a file of ten bytes.
		const packed = packedZeros(64);
		assert.ok(packed.length < 100_000, `${packed.length} bytes packed`);
		for (const descriptor of [undefined, "signed"] as const) {
			const b = buildZip([
				{ name: "before.txt", data: "before" },
				{ name: "DI_CONNECT/big.json", data: "0123456789", packed, descriptor },
				{ name: "after.txt", data: "after", method: 0 },
			]);
			const entries = readZip(b.zip);
			assert.deepEqual(entries.map((e) => [e.name, e.size]), [["before.txt", 6], ["DI_CONNECT/big.json", 10], ["after.txt", 5]], "the listing gives the size as the directory declares it");
			refused("64 MB entered as 10 bytes", () => entries[1]!.read(), tooMuch("DI_CONNECT/big.json", 10));
			refused("64 MB entered as 10 bytes, asked a second time", () => entries[1]!.read(), tooMuch("DI_CONNECT/big.json", 10));
			assert.equal(entries[0]!.read().toString(), "before");
			assert.equal(entries[2]!.read().toString(), "after");
		}
		// Nothing is wrong with packed bytes made this way: entered with their true size they are read.
		const honest = readZip(buildZip([{ name: "zeros.bin", data: Buffer.alloc(2 << 20), packed: packedZeros(2) }]).zip)[0]!;
		assert.equal(honest.size, 2 << 20);
		assert.equal(Buffer.compare(honest.read(), Buffer.alloc(2 << 20)), 0);
	});

	it("what lies behind the size the directory declares is not unpacked: damage there is never reached", () => {
		// A megabyte of zeros, and after it bytes zlib refuses, or nothing where the stream should go on.
		const damage = Buffer.from("0700", "hex");
		const nothing = Buffer.alloc(0);
		assert.equal(zlibSays(packedZeros(1, damage)), "invalid block type");
		assert.equal(zlibSays(packedZeros(1, nothing)), "unexpected end of file");
		const entry = (then: Uint8Array, declared: number) => readZip(buildZip([{ name: "big.bin", data: "", packed: packedZeros(1, then), declared }]).zip)[0]!;
		// Entered as two megabytes, the entry is unpacked as far as the damage, and that is what the refusal names.
		refused("damage inside the declared size", () => entry(damage, 2 << 20).read(), "damaged zip: big.bin cannot be unpacked (invalid block type)");
		refused("a stream that stops inside the declared size", () => entry(nothing, 2 << 20).read(), "damaged zip: big.bin cannot be unpacked (unexpected end of file)");
		// Entered as ten bytes, it is given up long before: a reader that unpacked all there is and
		// compared sizes afterwards would have met the damage first.
		refused("damage far behind the declared size", () => entry(damage, 10).read(), tooMuch("big.bin", 10));
		refused("a stream that stops far behind the declared size", () => entry(nothing, 10).read(), tooMuch("big.bin", 10));
	});

	it("an entry may unpack to exactly what the directory declares: one byte more is too much, one byte fewer does not match", () => {
		// The lengths around 16,384 are the ones at which zlib hands over a full buffer of output.
		for (const length of [2, 3, 16, 300, 16_383, 16_384, 16_385, 40_000]) {
			for (const [what, data] of [["text that packs well", Buffer.alloc(length, "x")], ["bytes that do not pack", noise(length)]] as const) {
				const entry = (declared: number) => readZip(buildZip([{ name: "a.bin", data, declared }]).zip)[0]!;
				assert.equal(Buffer.compare(entry(length).read(), data), 0, `${length} bytes of ${what}, entered as they are`);
				refused(`${length} bytes of ${what} entered as ${length - 1}`, () => entry(length - 1).read(), tooMuch("a.bin", length - 1));
				refused(`${length} bytes of ${what} entered as ${length + 1}`, () => entry(length + 1).read(), "damaged zip: a.bin does not match its checksum");
			}
		}
		// A megabyte entered as one byte short of a megabyte.
		refused("a megabyte entered as one byte less", () => readZip(buildZip([{ name: "zeros.bin", data: Buffer.alloc(1 << 20), declared: (1 << 20) - 1 }]).zip)[0]!.read(), tooMuch("zeros.bin", (1 << 20) - 1));
	});

	/** The first entry of a zip of two, entered as holding nothing whatever is given here. */
	const enteredAsEmpty = (p: Partial<Part>) => readZip(buildZip([{ name: "nothing.txt", ...p, declared: 0 }, { name: "after.txt", data: "after" }]).zip)[0]!;

	it("an entry declared to hold nothing is read as nothing when that is so, and refused when its packed data holds more", () => {
		// Deflating nothing gives two bytes, and they unpack to nothing.
		assert.equal(enteredAsEmpty({}).size, 0);
		assert.equal(enteredAsEmpty({}).read().length, 0);
		assert.equal(enteredAsEmpty({ descriptor: "signed" }).read().length, 0);
		for (const length of [2, 3, 16, 16_384, 40_000]) {
			refused(`${length} bytes entered as none`, () => enteredAsEmpty({ data: Buffer.alloc(length, "x") }).read(), tooMuch("nothing.txt", 0));
			refused(`${length} bytes that do not pack entered as none`, () => enteredAsEmpty({ data: noise(length) }).read(), tooMuch("nothing.txt", 0));
		}
		const bomb = enteredAsEmpty({ packed: packedZeros(64) });
		assert.equal(bomb.size, 0);
		refused("64 MB entered as none", () => bomb.read(), tooMuch("nothing.txt", 0));
		// A single byte is refused too, and the refusal names the entry.
		assert.throws(() => enteredAsEmpty({ data: "x" }).read(), (err: unknown) => err instanceof ZipError && err.message.startsWith("damaged zip: nothing.txt "));
		// A stored entry is not unpacked: its bytes are simply not what the directory says.
		refused("a stored entry of 9 bytes entered as none", () => enteredAsEmpty({ data: "nine byte", method: 0 }).read(), "damaged zip: nothing.txt does not match its checksum");
	});

	it("an entry declared to hold nothing whose packed data holds one byte is refused in the same words as one that holds more", () => {
		refused("one byte entered as none", () => enteredAsEmpty({ data: "x" }).read(), tooMuch("nothing.txt", 0));
		refused("one byte that is zero entered as none", () => enteredAsEmpty({ data: new Uint8Array(1) }).read(), tooMuch("nothing.txt", 0));
	});

	it("a directory that holds more entries than the end record counts is refused, not read short", () => {
		const parts: Part[] = [{ name: "one.txt", data: "one" }, { name: "two.txt", data: "two", method: 0 }, { name: "three.txt", data: "three" }];
		assert.deepEqual(contents(buildZip(parts).zip).map(([name]) => name), ["one.txt", "two.txt", "three.txt"]);
		for (const count of [2, 1, 0]) {
			const b = buildZip(parts, { count });
			assert.equal(b.zip.readUInt16LE(b.end + 10), count);
			refused(`three entries counted as ${count}`, () => readZip(b.zip), DIRECTORY_SHORT);
			refused(`three entries counted as ${count}, before a comment`, () => readZip(buildZip(parts, { count, comment: "a comment" }).zip), DIRECTORY_SHORT);
		}
		// One more than there is runs into the end record, as before.
		refused("three entries counted as 4", () => readZip(buildZip(parts, { count: 4 }).zip), NO_DIRECTORY);
	});

	it("a count that wrapped at 65,536 in a zip written without zip64 is refused, not read as the few entries the count is left with", () => {
		const many = (count: number) => buildZip(Array.from({ length: count }, (_, i) => ({ name: `f${i}`, data: i % 5000 === 0 ? `content ${i}` : "", method: 0 })));
		const full = many(65_536);
		assert.equal(full.zip.readUInt16LE(full.end + 10), 0, "the count has 16 bits: 65,536 entries are written as none");
		refused("65,536 entries, counted as none", () => readZip(full.zip), DIRECTORY_SHORT);
		const more = many(65_541);
		assert.equal(more.zip.readUInt16LE(more.end + 10), 5);
		refused("65,541 entries, counted as five", () => readZip(more.zip), DIRECTORY_SHORT);
		// A count that did not wrap is read to its last entry: no zip is refused for being large.
		const most = readZip(many(65_534).zip);
		assert.equal(most.length, 65_534);
		assert.deepEqual([most[0]!.name, most[0]!.read().toString(), most[65_000]!.read().toString(), most[65_533]!.name, most[65_533]!.read().length], ["f0", "content 0", "content 65000", "f65533", 0]);
	});

	it("a directory that does not end where its counted entries end is refused: its size is the one the end record gives", () => {
		const parts: Part[] = [{ name: "one.txt", data: "one" }, { name: "two.txt", data: "two", method: 0 }, { name: "three.txt", data: "three" }];
		// Bytes after the last counted entry that the end record counts as directory.
		for (const tail of [Buffer.alloc(1), Buffer.from("more"), Buffer.alloc(46), Buffer.alloc(46, 0xff)]) {
			refused(`${tail.length} bytes of directory after the last entry`, () => readZip(buildZip(parts, { directoryTail: tail }).zip), DIRECTORY_SHORT);
		}
		// A size that is not what the entries take, the count being right.
		const b = buildZip(parts);
		const size = b.zip.readUInt32LE(b.end + 12);
		assert.equal(b.zip.readUInt32LE(b.end + 16) + size, b.end, "written as it should be, the directory ends at the end record");
		for (const wrong of [size - 1, size + 1, 0, size * 2]) refused(`a directory of ${size} bytes said to have ${wrong}`, () => readZip(patched(b, b.end + 12, wrong)), DIRECTORY_SHORT);
		// What the size does not count is not the directory's: bytes between it and the end record are left alone.
		const gap = Buffer.concat([b.zip.subarray(0, b.end), Buffer.from("not the directory's"), b.zip.subarray(b.end)]);
		assert.deepEqual(contents(gap), contents(b.zip));
	});

	it("the kit's zips and this file's are read alike", () => {
		// The other import tests build their zips with the kit; the writer here must not be a dialect of its own.
		const files = { "a/one.txt": "one", "two.bin": "two two two two two two", "empty.txt": "" };
		const mine = (method: number) => buildZip(Object.entries(files).map(([name, data]) => ({ name, data, method }))).zip;
		assert.deepEqual(contents(mine(8)), contents(makeZip(files)));
		assert.deepEqual(contents(mine(0)), contents(makeZip(files, { store: true })));
		assert.deepEqual(mine(0), makeZip(files, { store: true }), "byte for byte, when nothing special is asked of it");
	});
});

// The checks on sizes, counts and end records must not turn away a sound zip, whoever wrote it. The
// zips above come from this file's own writer; these come from the programs a Mac has for it.
describe("zips made by other programs are read", () => {
	const FILES: Record<string, Buffer> = {
		"text.txt": Buffer.from("some text that packs well ".repeat(200)),
		"tiny.txt": Buffer.from("x"),
		"empty.txt": Buffer.alloc(0),
		"sub folder/noise.bin": noise(3000),
		"sub folder/три.txt": Buffer.from("три ".repeat(50)),
	};
	/** What a program started here is given: nothing of the caller's, and no locale or time zone of the computer's. */
	const TOOL_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" };

	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()!();
	});

	/** A folder of the test's own, removed when the test is over, with the files in its folder "in". */
	function workFolder(): string {
		const dir = mkdtempSync(join(tmpdir(), "garmin-archive-readers-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		for (const [name, data] of Object.entries(FILES)) {
			mkdirSync(dirname(join(dir, "in", name)), { recursive: true });
			writeFileSync(join(dir, "in", name), data);
		}
		return dir;
	}

	function run(command: string, args: string[], o: { cwd: string; input?: string }) {
		const r = spawnSync(command, args, { cwd: o.cwd, input: o.input, encoding: "utf8", env: TOOL_ENV, timeout: 60_000 });
		assert.equal(r.status, 0, `${command} ${args.join(" ")}: ${r.error?.message ?? ""}${r.stderr}`);
	}

	const digest = (files: [string, Buffer][]) => files.map(([name, data]) => [name, data.length, sha256(data)]).sort();

	/** The zip is read, and holds the files as they were written, each under its name (after `prefix`). */
	function readsBack(what: string, path: string, prefix = "") {
		const zip = readFileSync(path);
		const entries = readZip(zip);
		assert.deepEqual(digest(entries.map((e) => [e.name, e.read()])), digest(Object.entries(FILES).map(([name, data]) => [prefix + name, data])), what);
		return zip;
	}

	/** What a sound zip is made of, read from its directory the plain way: for telling what a program wrote. */
	function make(zip: Buffer): string {
		let end = zip.length - 22;
		while (zip.readUInt32LE(end) !== 0x06054b50) end--;
		const made = { entries: zip.readUInt16LE(end + 10), stored: 0, deflated: 0, descriptors: 0, extraFields: new Set<string>() };
		for (let i = 0, o = zip.readUInt32LE(end + 16); i < made.entries; i++) {
			if (zip.readUInt16LE(o + 8) & 8) made.descriptors++;
			if (zip.readUInt16LE(o + 10) === 8) made.deflated++;
			else made.stored++;
			made.extraFields.add(`${zip.readUInt16LE(zip.readUInt32LE(o + 42) + 28)}/${zip.readUInt16LE(o + 30)}`);
			o += 46 + zip.readUInt16LE(o + 28) + zip.readUInt16LE(o + 30) + zip.readUInt16LE(o + 32);
		}
		return `${made.entries} entries, ${made.stored} stored, ${made.deflated} deflated, ${made.descriptors} with a data descriptor, extra fields (local/directory) ${[...made.extraFields].join(" ")}, a comment of ${zip.readUInt16LE(end + 20)} bytes`;
	}

	it("zips made by /usr/bin/zip: plain, with its extra fields, with data descriptors, stored, and with a comment that holds the mark of an end record", (t) => {
		if (!existsSync("/usr/bin/zip")) return t.skip("there is no /usr/bin/zip on this computer");
		const dir = workFolder();
		const variants: [string, string[], string?][] = [
			["plain", ["-X"]],
			["with its extra fields", []],
			["with data descriptors", ["-fd"]],
			["stored", ["-0"]],
			["with a comment", ["-z"], "see PK\x05\x06 in the format\n"],
		];
		for (const [what, options, input] of variants) {
			const out = join(dir, `${what.replace(/ /g, "-")}.zip`);
			run("/usr/bin/zip", ["-q", "-r", ...options, out, "."], { cwd: join(dir, "in"), input });
			t.diagnostic(`zip ${what}: ${make(readsBack(`zip ${what}`, out))}`);
		}
	});

	it("zips made by /usr/bin/ditto, the way the Finder packs a folder: with and without the folder's own name in front", (t) => {
		if (!existsSync("/usr/bin/ditto")) return t.skip("there is no /usr/bin/ditto on this computer");
		const dir = workFolder();
		const plain = ["-c", "-k", "--norsrc", "--noextattr", "--noqtn"];
		run("/usr/bin/ditto", [...plain, join(dir, "in"), join(dir, "ditto.zip")], { cwd: dir });
		t.diagnostic(`ditto: ${make(readsBack("ditto", join(dir, "ditto.zip")))}`);
		run("/usr/bin/ditto", [...plain, "--keepParent", join(dir, "in"), join(dir, "ditto-parent.zip")], { cwd: dir });
		t.diagnostic(`ditto --keepParent: ${make(readsBack("ditto --keepParent", join(dir, "ditto-parent.zip"), "in/"))}`);
	});

	/** A python3 that runs and has zipfile and zlib, or why there is none. */
	function findPython(): { python?: string; why?: string } {
		const tried: string[] = [];
		for (const folder of new Set((process.env.PATH ?? "").split(delimiter).filter(Boolean))) {
			const candidate = join(folder, "python3");
			if (!existsSync(candidate)) continue;
			// On a Mac /usr/bin/python3 is a stand-in that asks to install the developer tools when they are not there.
			if (process.platform === "darwin" && candidate === "/usr/bin/python3") {
				const tools = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", env: TOOL_ENV, timeout: 20_000 });
				if (tools.status !== 0 || !existsSync(join(tools.stdout.trim(), "usr", "bin", "python3"))) {
					tried.push(`${candidate} (a stand-in without the developer tools)`);
					continue;
				}
			}
			const r = spawnSync(candidate, ["-I", "-c", "import zipfile, zlib"], { encoding: "utf8", env: TOOL_ENV, timeout: 20_000 });
			if (r.status === 0) return { python: candidate };
			tried.push(candidate);
		}
		return { why: tried.length ? `no python3 that runs with zipfile and zlib (tried ${tried.join(", ")})` : "there is no python3 on the PATH" };
	}

	it("zips made by Python's zipfile: deflated, stored and deflated mixed under a comment that holds the mark of an end record, and written to a stream that cannot seek", (t) => {
		const { python, why } = findPython();
		if (!python) return t.skip(why);
		const dir = workFolder();
		const code = [
			"import io, os, sys, zipfile",
			"work = sys.argv[1]",
			"names = sorted(os.path.relpath(os.path.join(at, f), os.path.join(work, 'in')) for at, _, fs in os.walk(os.path.join(work, 'in')) for f in fs)",
			"def fill(z, mixed):",
			"    for i, n in enumerate(names):",
			"        z.write(os.path.join(work, 'in', n), n.replace(os.sep, '/'), compress_type=(zipfile.ZIP_STORED if mixed and i % 2 else zipfile.ZIP_DEFLATED))",
			"with zipfile.ZipFile(os.path.join(work, 'deflated.zip'), 'w') as z:",
			"    fill(z, False)",
			"with zipfile.ZipFile(os.path.join(work, 'mixed.zip'), 'w') as z:",
			"    fill(z, True)",
			"    z.comment = b'written by zipfile, see PK\\x05\\x06'",
			"class Unseekable(io.RawIOBase):",
			"    def __init__(self, f): self.f = f",
			"    def writable(self): return True",
			"    def write(self, b): return self.f.write(b)",
			"with open(os.path.join(work, 'stream.zip'), 'wb') as f:",
			"    with zipfile.ZipFile(Unseekable(f), 'w') as z:",
			"        fill(z, True)",
		].join("\n");
		run(python, ["-I", "-X", "utf8", "-c", code, dir], { cwd: dir });
		for (const [what, file] of [["deflated", "deflated.zip"], ["mixed, with a comment", "mixed.zip"], ["written to a stream that cannot seek", "stream.zip"]] as const) {
			t.diagnostic(`zipfile ${what}: ${make(readsBack(`zipfile ${what}`, join(dir, file)))}`);
		}
	});
});

// ---- CSV ---------------------------------------------------------------------------

describe("CSV as Strava writes it", () => {
	it("a quoted cell at the very end of the file, with no line break after it, closes its row", () => {
		assert.deepEqual(parseCsv('a,"b"'), [["a", "b"]]);
		assert.deepEqual(parseCsv('id,name\n7,"Up the hill, and down"'), [["id", "name"], ["7", "Up the hill, and down"]]);
		assert.deepEqual(parseCsv('1,"said ""stop"""'), [["1", 'said "stop"']]);
		assert.deepEqual(parseCsv('1,"two\nlines"'), [["1", "two\nlines"]]);
		assert.deepEqual(parseCsv('"alone"'), [["alone"]]);
	});

	it("an empty quoted cell is an empty cell, wherever in the row it stands", () => {
		// Strava writes an empty text as "" and a missing value as nothing: 1806 and 73,553 cells of the real archive.
		assert.deepEqual(parseCsv('"",a,"",,b,""\n'), [["", "a", "", "", "b", ""]]);
		assert.deepEqual(parseCsv('"",a,"",,b,""\n'), parseCsv(",a,,,b,\n"));
		assert.deepEqual(parseCsv('a,""'), [["a", ""]], "also as the last thing in the file");
		assert.deepEqual(parseCsv('"",""\n"",""'), [["", ""], ["", ""]]);
		assert.deepEqual(parseCsv('1,"","""",""\n'), [["1", "", '"', ""]], "four quotes are one quote, two are nothing");
	});

	it("a blank line is no row, wherever it is and whatever ends it", () => {
		assert.deepEqual(parseCsv("a\n\nb\n"), [["a"], ["b"]]);
		assert.deepEqual(parseCsv("\n\na,b\n\n\n1,2\n\n"), [["a", "b"], ["1", "2"]]);
		assert.deepEqual(parseCsv("a,b\r\n\r\n1,2\r\n\r\n"), [["a", "b"], ["1", "2"]]);
		assert.deepEqual(parseCsv("a\r\rb\r"), [["a"], ["b"]]);
		assert.deepEqual(parseCsv(""), []);
		assert.deepEqual(parseCsv("\n"), []);
		assert.deepEqual(parseCsv("\r\n\n\r"), []);
		// A row of empty cells is a row: it has a comma.
		assert.deepEqual(parseCsv(",\n,,\n"), [["", ""], ["", "", ""]]);
		assert.deepEqual(parseCsv("a\n,"), [["a"], ["", ""]]);
	});

	it("cells of nothing but spaces are kept as they are, and so are spaces at the edges of a cell", () => {
		assert.deepEqual(parseCsv("a, ,b\n  ,   \n"), [["a", " ", "b"], ["  ", "   "]]);
		assert.deepEqual(parseCsv(" \n"), [[" "]], "a line of one space is a row of one cell");
		assert.deepEqual(parseCsv("x\n   \ny"), [["x"], ["   "], ["y"]]);
		assert.deepEqual(parseCsv(' Evening ride ,"  quoted  ",\t\n'), [[" Evening ride ", "  quoted  ", "\t"]]);
		assert.deepEqual(parseCsv("1, \u202f,\u00a0\n"), [["1", " \u202f", "\u00a0"]], "the spaces of Strava's dates are text like any other");
	});

	it("a carriage return alone ends a line, like a line feed or the two together", () => {
		assert.deepEqual(parseCsv("a,b\r1,2\r"), [["a", "b"], ["1", "2"]]);
		assert.deepEqual(parseCsv("a,b\r1,2"), [["a", "b"], ["1", "2"]]);
		assert.deepEqual(parseCsv("a\rb\r\nc\nd\n\re"), [["a"], ["b"], ["c"], ["d"], ["e"]]);
		assert.deepEqual(parseCsv('"kept\rinside"\r"and\r\nhere"\r'), [["kept\rinside"], ["and\r\nhere"]], "inside quotes it is part of the cell");
		assert.deepEqual(parseCsv("a,\r,b\r"), [["a", ""], ["", "b"]]);
	});

	/** A generator of numbers from 0 up to 1 that gives the same ones every time (mulberry32). */
	function seeded(seed: number): () => number {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) >>> 0;
			let t = a;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	const PIECES = ["a", "b", "Z", "7", "0,5", " ", "  ", '"', '""', ",", "\n", "\r", "\r\n", "ё", "Жара", "\u202f", "\u00a0", "\t", "'", ";", "🚴", "-", "г.,", "=1+1"];

	/** A table of 0 to 6 rows of 1 to 7 cells, each cell 0 to 5 pieces long. A row is never one empty cell: that is a blank line. */
	function someTable(random: () => number): string[][] {
		const upTo = (n: number) => Math.floor(random() * (n + 1));
		const table = Array.from({ length: upTo(6) }, () => Array.from({ length: 1 + upTo(6) }, () => Array.from({ length: random() < 0.3 ? 0 : upTo(5) }, () => PIECES[upTo(PIECES.length - 1)]!).join("")));
		for (const row of table) if (row.length === 1 && row[0] === "") row[0] = "x";
		return table;
	}

	/**
	 * The table as Strava writes it: a cell in quotes exactly when it holds a comma, a quote or a
	 * line break, quotes doubled; an empty cell as "" or as nothing (it writes both).
	 */
	function writeCsv(table: string[][], random: () => number, lineEnd: string, lastLineEnd: boolean): string {
		const cell = (v: string) => (v === "" ? (random() < 0.5 ? '""' : "") : /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
		const lines = table.map((row) => row.map(cell).join(","));
		return lines.join(lineEnd) + (lastLineEnd && lines.length ? lineEnd : "");
	}

	it("any table written the way Strava writes CSV comes back cell for cell", () => {
		const random = seeded(20261126);
		const styles: [string, string, boolean][] = [["as Strava: line feeds, one at the end", "\n", true], ["no line break at the end", "\n", false], ["carriage return and line feed", "\r\n", true], ["carriage returns alone", "\r", true], ["carriage returns, none at the end", "\r", false]];
		let cells = 0;
		let quoted = 0;
		for (let n = 0; n < 600; n++) {
			const table = someTable(random);
			for (const [what, lineEnd, lastLineEnd] of styles) {
				const text = writeCsv(table, random, lineEnd, lastLineEnd);
				assert.deepEqual(parseCsv(text), table, `table ${n}, ${what}: ${JSON.stringify(text)}`);
				assert.deepEqual(parseCsv(`\ufeff${text}`), table, `table ${n}, ${what}, after a byte order mark`);
				quoted += (text.match(/"/g) ?? []).length;
			}
			cells += table.flat().length;
		}
		// The generator did its work: thousands of cells, many of them quoted.
		assert.ok(cells > 5000 && quoted > 20000, `${cells} cells, ${quoted} quotes`);
	});
});

// ---- Strava's dates ------------------------------------------------------------------

/** The moment as ISO text, or "refused". */
const read = (text: string) => {
	const ms = parseStravaDate(text);
	return ms === undefined ? "refused" : new Date(ms).toISOString();
};

describe("the date of a Strava activity", () => {
	// The words Strava's Russian writes (all twelve are in the real list), and the shorter
	// spellings other versions of the same wording use.
	const RUSSIAN: [string, number][] = [["янв.", 1], ["февр.", 2], ["мар.", 3], ["апр.", 4], ["мая", 5], ["июн.", 6], ["июл.", 7], ["авг.", 8], ["сент.", 9], ["окт.", 10], ["нояб.", 11], ["дек.", 12], ["фев.", 2], ["сен.", 9], ["ноя.", 11], ["май", 5]];
	const ENGLISH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	const iso = (month: number, day: number, time: string) => `2022-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${time}.000Z`;

	it("every Russian month word is its month, with its full stop and without", () => {
		for (const [word, month] of RUSSIAN) {
			const bare = word.replace(".", "");
			assert.equal(read(`17 ${word} 2022\u202fг., 06:07:08`), iso(month, 17, "06:07:08"), word);
			assert.equal(read(`17 ${bare} 2022\u202fг., 06:07:08`), iso(month, 17, "06:07:08"), `${bare} without a full stop`);
			assert.equal(read(`17 ${bare}. 2022\u202fг., 06:07:08`), iso(month, 17, "06:07:08"), `${bare} with a full stop`);
			assert.equal(read(`17 ${bare.toUpperCase()} 2022\u202fг., 06:07:08`), iso(month, 17, "06:07:08"), `${bare} in capitals`);
		}
		assert.equal(new Set(RUSSIAN.map(([, month]) => month)).size, 12);
	});

	it("every English month is its month, with a full stop and without, in the 12-hour and the 24-hour form", () => {
		for (const [i, word] of ENGLISH.entries()) {
			assert.equal(read(`${word} 17, 2022, 6:07:08 AM`), iso(i + 1, 17, "06:07:08"), word);
			assert.equal(read(`${word}. 17, 2022, 6:07:08 PM`), iso(i + 1, 17, "18:07:08"), `${word} with a full stop`);
			assert.equal(read(`${word} 17, 2022, 18:07:08`), iso(i + 1, 17, "18:07:08"), `${word}, 24-hour`);
			assert.equal(read(`${word.toLowerCase()} 17, 2022, 6:07:08 pm`), iso(i + 1, 17, "18:07:08"), `${word} in small letters`);
		}
	});

	it("days and hours of one digit are read like those of two", () => {
		assert.equal(read("5 мая 2022\u202fг., 8:05:09"), "2022-05-05T08:05:09.000Z");
		assert.equal(read("5 мая 2022\u202fг., 08:05:09"), "2022-05-05T08:05:09.000Z");
		assert.equal(read("05 мая 2022\u202fг., 08:05:09"), "2022-05-05T08:05:09.000Z");
		assert.equal(read("1 янв. 2022\u202fг., 0:00:00"), "2022-01-01T00:00:00.000Z");
		assert.equal(read("31 дек. 2022\u202fг., 23:59:59"), "2022-12-31T23:59:59.000Z");
		assert.equal(read("May 5, 2022, 8:05:09 AM"), "2022-05-05T08:05:09.000Z");
		assert.equal(read("May 05, 2022, 08:05:09 AM"), "2022-05-05T08:05:09.000Z");
		assert.equal(read("May 5, 2022, 8:05:09"), "2022-05-05T08:05:09.000Z");
		assert.equal(read("Jan 1, 2022, 0:00:00"), "2022-01-01T00:00:00.000Z");
	});

	it("the 12-hour form: 12 AM is the hour after midnight, 12 PM the hour after noon, and the rest follow", () => {
		for (let hour = 1; hour <= 12; hour++) {
			const two = (n: number) => String(n).padStart(2, "0");
			assert.equal(read(`Jun 9, 2022, ${hour}:00:00 AM`), iso(6, 9, `${two(hour % 12)}:00:00`), `${hour} AM`);
			assert.equal(read(`Jun 9, 2022, ${hour}:00:00 PM`), iso(6, 9, `${two((hour % 12) + 12)}:00:00`), `${hour} PM`);
		}
		assert.equal(read("Jun 9, 2022, 12:00:00 AM"), "2022-06-09T00:00:00.000Z", "midnight");
		assert.equal(read("Jun 9, 2022, 12:00:00 PM"), "2022-06-09T12:00:00.000Z", "noon");
		assert.equal(read("Jun 9, 2022, 12:59:59 AM"), "2022-06-09T00:59:59.000Z");
		assert.equal(read("Jun 9, 2022, 11:59:59 PM"), "2022-06-09T23:59:59.000Z");
		// The space before AM is a narrow no-break one in newer wordings, and may be missing.
		assert.equal(read("Jun 9, 2022, 12:00:00\u202fAM"), "2022-06-09T00:00:00.000Z");
		assert.equal(read("Jun 9, 2022, 12:00:00PM"), "2022-06-09T12:00:00.000Z");
	});

	it("an ordinary space, a no-break space and a narrow no-break space are the same in every gap", () => {
		const spaces: [string, string][] = [["an ordinary space", " "], ["U+00A0", "\u00a0"], ["U+202F", "\u202f"]];
		const russian = ["24", "апр.", "2021", "г.,", "08:25:00"];
		const english = ["Apr", "24,", "2021,", "8:25:00", "PM"];
		for (const [what, space] of spaces) {
			assert.equal(read(russian.join(space)), "2021-04-24T08:25:00.000Z", `${what} everywhere, Russian`);
			assert.equal(read(english.join(space)), "2021-04-24T20:25:00.000Z", `${what} everywhere, English`);
			for (let gap = 1; gap < 5; gap++) {
				const withOne = (words: string[]) => words.map((w, i) => (i === 0 ? w : (i === gap ? space : " ") + w)).join("");
				assert.equal(read(withOne(russian)), "2021-04-24T08:25:00.000Z", `${what} in gap ${gap}, Russian`);
				assert.equal(read(withOne(english)), "2021-04-24T20:25:00.000Z", `${what} in gap ${gap}, English`);
			}
		}
		// As the real list has it: ordinary spaces, and a narrow one before "г.".
		assert.equal(read("24 апр. 2021\u202fг., 08:25:00"), "2021-04-24T08:25:00.000Z");
	});

	it("what is not one of the two wordings is refused: another language, a thirteenth month, anything after the time, an empty cell", () => {
		const refusedTexts: [string, string][] = [
			["Ukrainian", "24 квіт. 2021\u202fр., 08:25:00"],
			["Russian months in a Ukrainian frame", "24 апр. 2021\u202fр., 08:25:00"],
			["German", "24.04.2021, 08:25:00"],
			["French", "24 avr. 2021, 08:25:00"],
			["Portuguese", "24 de abr. de 2021, 08:25:00"],
			["English with the day first", "24 Apr 2021, 08:25:00"],
			["ISO", "2021-04-24T08:25:00Z"],
			["ISO with a space", "2021-04-24 08:25:00"],
			["a thirteenth Russian month", "24 ундек. 2021\u202fг., 08:25:00"],
			["a Russian word that only begins like a month", "24 маяк 2021\u202fг., 08:25:00"],
			["a Russian word that only ends like a month", "24 помая 2021\u202fг., 08:25:00"],
			["a thirteenth English month", "Und 24, 2021, 8:25:00 AM"],
			["a month by its number", "4 24, 2021, 8:25:00 AM"],
			["Russian, a zone after the time", "24 апр. 2021\u202fг., 08:25:00 UTC"],
			["Russian, AM after the time", "24 апр. 2021\u202fг., 08:25:00 AM"],
			["Russian, a fraction of a second", "24 апр. 2021\u202fг., 08:25:00.500"],
			["English, a zone after the time", "Apr 24, 2021, 8:25:00 AM UTC"],
			["English, a zone instead of AM", "Apr 24, 2021, 8:25:00 GMT"],
			["English, a fraction of a second", "Apr 24, 2021, 8:25:00.500 AM"],
			["text before the date, Russian", "сб, 24 апр. 2021\u202fг., 08:25:00"],
			["text before the date, English", "Sat, Apr 24, 2021, 8:25:00 AM"],
			["no time, Russian", "24 апр. 2021\u202fг."],
			["no time, English", "Apr 24, 2021"],
			["no seconds, Russian", "24 апр. 2021\u202fг., 08:25"],
			["no seconds, English", "Apr 24, 2021, 8:25 AM"],
			["a year of two digits", "24 апр. 21\u202fг., 08:25:00"],
			["two dates in one cell", "24 апр. 2021\u202fг., 08:25:00\n25 апр. 2021\u202fг., 08:25:00"],
			["an empty cell", ""],
			["spaces", "  \u202f "],
			["a number", "1619252700"],
		];
		for (const [what, text] of refusedTexts) assert.equal(parseStravaDate(text), undefined, `${what}: ${JSON.stringify(text)}`);
	});

	it("a day or a time that does not exist is refused, not moved to the next one", () => {
		for (const text of ["30 февр. 2022\u202fг., 08:05:09", "32 янв. 2022\u202fг., 08:05:09", "0 янв. 2022\u202fг., 08:05:09", "31 апр. 2022\u202fг., 08:05:09", "5 янв. 2022\u202fг., 25:61:61", "5 янв. 2022\u202fг., 08:60:00", "Feb 30, 2022, 8:05:09 AM", "Jan 5, 2022, 13:05:09 PM", "Jan 5, 2022, 8:05:60 AM"]) {
			assert.equal(parseStravaDate(text), undefined, text);
		}
	});

	/** The narrow no-break space Strava's Russian puts before "г.". */
	const NARROW = String.fromCharCode(0x202f);
	const two = (n: number) => String(n).padStart(2, "0");
	/** The moment as `read` gives it. */
	const moment = (year: number, month: number, day: number, hour: number, minute: number, second: number) => `${String(year).padStart(4, "0")}-${two(month)}-${two(day)}T${two(hour)}:${two(minute)}:${two(second)}.000Z`;
	/** How many days a month has, from the calendar's rule and not from the runtime's dates. */
	const daysIn = (year: number, month: number) => [31, (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;

	it("every day a month has is read and no other: not day 0, not the day after the last, and 29 February only in a leap year", () => {
		assert.deepEqual([1900, 2000, 2023, 2024, 2100].map((year) => daysIn(year, 2)), [28, 29, 28, 29, 28], "a year that ends a century is a leap year only every 400 years");
		let exist = 0;
		let doNot = 0;
		for (const year of [1900, 2000, 2023, 2024, 2100]) {
			for (let month = 1; month <= 12; month++) {
				for (let day = 0; day <= 32; day++) {
					const exists = day >= 1 && day <= daysIn(year, month);
					const expected = exists ? moment(year, month, day, 8, 5, 9) : "refused";
					const russian = `${day} ${RUSSIAN[month - 1]![0]} ${year}${NARROW}г., 08:05:09`;
					const english = `${ENGLISH[month - 1]} ${day}, ${year}, 8:05:09 AM`;
					const english24 = `${ENGLISH[month - 1]} ${day}, ${year}, 08:05:09`;
					for (const text of [russian, english, english24]) assert.equal(read(text), expected, text);
					if (exists) exist++;
					else doNot++;
				}
			}
		}
		// Three years of 365 days and two of 366 were read; day 0 and what follows the last day of each month were not.
		assert.deepEqual([exist, doNot], [3 * 365 + 2 * 366, 5 * 12 * 33 - (3 * 365 + 2 * 366)]);
		// The edges by name, in both wordings.
		const edges: [string, string, string][] = [
			["day 0", `0 мар. 2024${NARROW}г., 08:05:09`, "Mar 0, 2024, 8:05:09 AM"],
			["29 February of a year that has none", `29 февр. 2023${NARROW}г., 08:05:09`, "Feb 29, 2023, 8:05:09 AM"],
			["29 February 1900", `29 февр. 1900${NARROW}г., 08:05:09`, "Feb 29, 1900, 8:05:09 AM"],
			["30 February of a leap year", `30 февр. 2024${NARROW}г., 08:05:09`, "Feb 30, 2024, 8:05:09 AM"],
			["30 February of another year", `30 февр. 2023${NARROW}г., 08:05:09`, "Feb 30, 2023, 8:05:09 AM"],
			["31 April", `31 апр. 2024${NARROW}г., 08:05:09`, "Apr 31, 2024, 8:05:09 AM"],
			["31 June", `31 июн. 2024${NARROW}г., 08:05:09`, "Jun 31, 2024, 8:05:09 AM"],
			["31 September", `31 сент. 2024${NARROW}г., 08:05:09`, "Sep 31, 2024, 8:05:09 AM"],
			["31 November", `31 нояб. 2024${NARROW}г., 08:05:09`, "Nov 31, 2024, 8:05:09 AM"],
			["32 December", `32 дек. 2024${NARROW}г., 08:05:09`, "Dec 32, 2024, 8:05:09 AM"],
			["day 99", `99 янв. 2024${NARROW}г., 08:05:09`, "Jan 99, 2024, 8:05:09 AM"],
		];
		for (const [what, russian, english] of edges) {
			assert.equal(parseStravaDate(russian), undefined, `${what}, Russian`);
			assert.equal(parseStravaDate(english), undefined, `${what}, English`);
		}
		assert.equal(read(`29 февр. 2024${NARROW}г., 08:05:09`), "2024-02-29T08:05:09.000Z");
		assert.equal(read("Feb 29, 2000, 8:05:09 AM"), "2000-02-29T08:05:09.000Z");
	});

	it("an hour goes to 23, a minute and a second to 59: 24:00:00, a minute 60 and a second 60 are no times, on any day", () => {
		let exist = 0;
		// A day in the middle of a month, where a time that ran over would still be that day; the last day of a month; the last of a year.
		for (const [day, month] of [[5, 1], [28, 2], [31, 12]] as const) {
			for (const hour of [0, 1, 12, 13, 22, 23, 24, 25, 99]) {
				for (const minute of [0, 59, 60, 61, 99]) {
					for (const second of [0, 59, 60, 61, 99]) {
						const exists = hour <= 23 && minute <= 59 && second <= 59;
						const expected = exists ? moment(2022, month, day, hour, minute, second) : "refused";
						const russian = `${day} ${RUSSIAN[month - 1]![0]} 2022${NARROW}г., ${two(hour)}:${two(minute)}:${two(second)}`;
						const english = `${ENGLISH[month - 1]} ${day}, 2022, ${hour}:${two(minute)}:${two(second)}`;
						assert.equal(read(russian), expected, russian);
						assert.equal(read(english), expected, english);
						if (exists) exist++;
					}
				}
			}
		}
		assert.equal(exist, 3 * 6 * 2 * 2);
		const edges: [string, string, string][] = [
			["hour 24", `5 янв. 2022${NARROW}г., 24:00:00`, "Jan 5, 2022, 24:00:00"],
			["hour 24 on the last day of a year", `31 дек. 2022${NARROW}г., 24:00:00`, "Dec 31, 2022, 24:00:00"],
			["minute 60", `5 янв. 2022${NARROW}г., 08:60:00`, "Jan 5, 2022, 8:60:00"],
			["minute 60 in the last hour of a day", `5 янв. 2022${NARROW}г., 23:60:00`, "Jan 5, 2022, 23:60:00"],
			["second 60", `5 янв. 2022${NARROW}г., 08:05:60`, "Jan 5, 2022, 8:05:60"],
			["second 60 at the end of a year", `31 дек. 2022${NARROW}г., 23:59:60`, "Dec 31, 2022, 23:59:60"],
		];
		for (const [what, russian, english] of edges) {
			assert.equal(parseStravaDate(russian), undefined, `${what}, Russian`);
			assert.equal(parseStravaDate(english), undefined, `${what}, English`);
		}
	});

	it("with AM or PM the hours are 1 to 12: 0 and 13 are no hours of that clock, though they are of the other", () => {
		for (let hour = 0; hour <= 14; hour++) {
			for (const half of ["AM", "PM", "am", "pm"]) {
				const expected = hour >= 1 && hour <= 12 ? moment(2022, 6, 9, (hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0), 7, 8) : "refused";
				for (const text of [`Jun 9, 2022, ${hour}:07:08 ${half}`, `Jun 9, 2022, ${two(hour)}:07:08 ${half}`, `Jun 9, 2022, ${hour}:07:08${NARROW}${half}`]) assert.equal(read(text), expected, text);
			}
		}
		// Without AM or PM the same numbers are hours of a 24-hour clock.
		assert.equal(read("Jun 9, 2022, 0:07:08"), "2022-06-09T00:07:08.000Z");
		assert.equal(read("Jun 9, 2022, 13:07:08"), "2022-06-09T13:07:08.000Z");
		// A minute or a second too many is none with AM or PM either.
		for (const text of ["Jun 9, 2022, 11:60:00 PM", "Jun 9, 2022, 11:59:60 PM", "Jun 9, 2022, 12:60:00 AM", "Jun 9, 2022, 12:00:60 PM"]) assert.equal(parseStravaDate(text), undefined, text);
	});

	it("a year below 100 is not read as a year of the 1900s", () => {
		// The runtime's own dates take the years 0 to 99 for 1900 to 1999.
		for (const [text, year] of [[`5 янв. 0022${NARROW}г., 08:05:09`, "0022"], ["Jan 5, 0022, 8:05:09 AM", "0022"], [`5 янв. 0000${NARROW}г., 08:05:09`, "0000"], ["Jan 5, 0099, 8:05:09 AM", "0099"]] as const) {
			const got = read(text);
			assert.ok(got === "refused" || got === `${year}-01-05T08:05:09.000Z`, `${text} was read as ${got}`);
		}
		assert.equal(read(`5 янв. 0100${NARROW}г., 08:05:09`), "0100-01-05T08:05:09.000Z");
	});

	it("a leap day and the last second of a year are read as they stand", () => {
		assert.equal(read("29 февр. 2024\u202fг., 23:59:59"), "2024-02-29T23:59:59.000Z");
		assert.equal(read("Feb 29, 2024, 11:59:59 PM"), "2024-02-29T23:59:59.000Z");
		assert.equal(read("31 дек. 2025\u202fг., 23:59:59"), "2025-12-31T23:59:59.000Z");
		assert.equal(parseStravaDate("1 янв. 1970\u202fг., 00:00:00"), 0, "the result counts milliseconds from 1970, UTC");
	});
});

// ---- the clock of a time zone -----------------------------------------------------------

describe("a moment on the clock of a time zone", () => {
	const at = (isoUtc: string, zone: string | undefined) => localText(Date.parse(isoUtc), zone);

	it("Tashkent is five hours ahead all year, and a late evening in UTC is the next day there", () => {
		assert.equal(at("2026-01-15T12:00:00Z", "Asia/Tashkent"), "2026-01-15 17:00:00");
		assert.equal(at("2026-07-15T12:00:00Z", "Asia/Tashkent"), "2026-07-15 17:00:00");
		assert.equal(at("2021-04-24T20:25:00Z", "Asia/Tashkent"), "2021-04-25 01:25:00");
		assert.equal(at("2025-12-31T19:00:00Z", "Asia/Tashkent"), "2026-01-01 00:00:00", "midnight is 00, not 24, and the year turns with it");
		assert.equal(at("2026-02-28T18:59:59Z", "Asia/Tashkent"), "2026-02-28 23:59:59");
	});

	it("Moscow is three hours ahead now, and was three or four while it changed its clocks", () => {
		assert.equal(at("2026-01-15T12:00:00Z", "Europe/Moscow"), "2026-01-15 15:00:00");
		assert.equal(at("2026-07-15T12:00:00Z", "Europe/Moscow"), "2026-07-15 15:00:00");
		// Spring 2010: 02:00 became 03:00.
		assert.equal(at("2010-03-27T22:59:59Z", "Europe/Moscow"), "2010-03-28 01:59:59");
		assert.equal(at("2010-03-27T23:00:00Z", "Europe/Moscow"), "2010-03-28 03:00:00");
		// Autumn 2010: 03:00 became 02:00.
		assert.equal(at("2010-10-30T22:59:59Z", "Europe/Moscow"), "2010-10-31 02:59:59");
		assert.equal(at("2010-10-30T23:00:00Z", "Europe/Moscow"), "2010-10-31 02:00:00");
		// October 2014: from four hours ahead for good back to three.
		assert.equal(at("2014-10-25T21:59:59Z", "Europe/Moscow"), "2014-10-26 01:59:59");
		assert.equal(at("2014-10-25T22:00:00Z", "Europe/Moscow"), "2014-10-26 01:00:00");
	});

	it("Los Angeles on both sides of both of its changes in a year", () => {
		// 14 March 2021: 02:00 became 03:00.
		assert.equal(at("2021-03-14T09:59:59Z", "America/Los_Angeles"), "2021-03-14 01:59:59");
		assert.equal(at("2021-03-14T10:00:00Z", "America/Los_Angeles"), "2021-03-14 03:00:00");
		// 7 November 2021: 02:00 became 01:00, so that hour is on the clock twice.
		assert.equal(at("2021-11-07T08:59:59Z", "America/Los_Angeles"), "2021-11-07 01:59:59");
		assert.equal(at("2021-11-07T09:00:00Z", "America/Los_Angeles"), "2021-11-07 01:00:00");
		// Behind UTC: an early morning in UTC is the day before there.
		assert.equal(at("2021-07-01T03:00:00Z", "America/Los_Angeles"), "2021-06-30 20:00:00");
		assert.equal(at("2021-01-01T03:00:00Z", "America/Los_Angeles"), "2020-12-31 19:00:00");
	});

	it("UTC, no zone, an empty zone and a zone nobody knows all give the UTC clock", () => {
		for (const zone of ["UTC", undefined, "", "Mars/Olympus_Mons", "Tashkent", "five hours ahead"]) {
			assert.equal(at("2021-04-24T20:25:00Z", zone), "2021-04-24 20:25:00", String(zone));
			assert.equal(at("2026-01-02T03:04:05Z", zone), "2026-01-02 03:04:05", String(zone));
			assert.equal(at("2026-11-26T00:00:00Z", zone), "2026-11-26 00:00:00", `${zone}: midnight`);
			assert.equal(at("2026-11-26T23:59:59.999Z", zone), "2026-11-26 23:59:59", `${zone}: the last moment of a day`);
		}
	});

	it("the text is YYYY-MM-DD HH:MM:SS on a 24-hour clock, the form Garmin's list has", () => {
		for (const zone of ["Asia/Tashkent", "Europe/Moscow", "America/Los_Angeles", "UTC", "Asia/Kathmandu", "Pacific/Kiritimati"]) {
			for (let hour = 0; hour < 24; hour++) {
				const text = localText(Date.UTC(2026, 0, 2, hour, 4, 5), zone);
				assert.match(text, /^2026-01-0[123] ([01]\d|2[0-3]):\d\d:05$/, `${zone} at ${hour} UTC`);
			}
		}
		assert.equal(at("2026-01-02T03:04:05Z", "Asia/Kathmandu"), "2026-01-02 08:49:05", "a zone that is not whole hours away");
		assert.equal(at("2026-01-02T13:04:05Z", "UTC"), "2026-01-02 13:04:05", "one in the afternoon is 13");
	});
});

describe("dates and clocks, whatever the computer's own time zone is", () => {
	const NO_NETWORK = join(HERE, "no-network.mjs");
	const IMPORTS = pathToFileURL(join(HERE, "..", "src", "imports.ts")).href;
	/** Letters outside ASCII written as escapes, so the text reaches the child whatever its locale. */
	const ascii = (code: string) => code.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	const moment = Date.UTC(2021, 3, 24, 20, 25, 0);
	const code = ascii(`
		import { localText, parseStravaDate } from ${JSON.stringify(IMPORTS)};
		console.log(JSON.stringify({
			// How far this process's own clock is from UTC: proof that TZ took.
			own: (Date.UTC(2021, 3, 24, 20, 25, 0) - new Date(2021, 3, 24, 20, 25, 0).getTime()) / 60000,
			russian: parseStravaDate("24 апр. 2021\u202fг., 20:25:00"),
			english: parseStravaDate("Apr 24, 2021, 8:25:00 PM"),
			winter: parseStravaDate("5 янв. 2022\u202fг., 02:30:00"),
			tashkent: localText(${moment}, "Asia/Tashkent"),
			losAngeles: localText(${moment}, "America/Los_Angeles"),
			none: localText(${moment}, undefined),
			unknown: localText(${moment}, "Mars/Olympus_Mons"),
		}));
	`);

	for (const [zone, minutesAhead] of [["Asia/Tashkent", 300], ["America/Los_Angeles", -420], ["Pacific/Kiritimati", 840], ["UTC", 0]] as const) {
		it(`on a computer in ${zone} a Strava date is the same moment in UTC and each zone's clock reads the same`, () => {
			const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, "--input-type=module", "-e", code], {
				encoding: "utf8",
				env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TZ: zone, GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() },
			});
			assert.equal(r.status, 0, r.stderr);
			assert.deepEqual(JSON.parse(r.stdout), {
				own: minutesAhead,
				russian: moment,
				english: moment,
				winter: Date.UTC(2022, 0, 5, 2, 30, 0),
				tashkent: "2021-04-25 01:25:00",
				losAngeles: "2021-04-24 13:25:00",
				none: "2021-04-24 20:25:00",
				unknown: "2021-04-24 20:25:00",
			});
		});
	}
});

// ---- Strava's activity types ---------------------------------------------------------------

describe("the sport of a Strava activity type", () => {
	const GROUPS: Record<string, string[]> = {
		cycling: ["Ride", "Virtual Ride", "E-Bike Ride", "Gravel Ride", "Mountain Bike Ride", "Handcycle", "Velomobile", "Велосипед", "Заезд", "Виртуальный заезд", "Заезд на электровелосипеде", "Гравийный заезд", "Заезд на горном велосипеде"],
		running: ["Run", "Trail Run", "Virtual Run", "Бег", "Забег", "Трейлраннинг", "Виртуальный забег"],
		walking_hiking: ["Walk", "Hike", "Ходьба", "Хайкинг", "Прогулка", "Поход"],
		swimming: ["Swim", "Плавание", "Заплыв"],
		gym: ["Weight Training", "Crossfit", "Workout with weights", "Силовая тренировка", "Кроссфит"],
		mind_body: ["Yoga", "Pilates", "Йога", "Пилатес"],
	};

	it("every type name of the table gives its group, in English and in Russian", () => {
		for (const [group, names] of Object.entries(GROUPS)) for (const name of names) assert.equal(stravaSport(name), group, name);
		assert.equal(Object.values(GROUPS).flat().length, 38);
		// Each group has names in both languages.
		for (const [group, names] of Object.entries(GROUPS)) assert.ok(names.some((n) => /^[a-z -]+$/i.test(n)) && names.some((n) => /^[а-яё ]+$/i.test(n)), group);
	});

	it("capitals, small letters and spaces around the name change nothing", () => {
		for (const [group, names] of Object.entries(GROUPS)) {
			for (const name of names) {
				for (const written of [name.toUpperCase(), name.toLowerCase(), ` ${name}`, `${name} `, `\t${name}\u00a0`, `  ${name.toUpperCase()}\n`]) assert.equal(stravaSport(written), group, JSON.stringify(written));
			}
		}
	});

	it("a type that is not in the table is 'other', also one that only holds a name of the table", () => {
		const others = [
			"Тренировка", "Workout", "", "   ", "Kitesurf", "Nordic Ski", "Беговые лыжи", "Гребля", "Rowing", "Стендап-сёрфинг",
			// A name of the table inside another name is not that name.
			"Ride with friends", "Pre-run", "Swimrun", "Runway", "Бег на лыжах", "Ходьба с палками", "Yoga Flow", "Hot Yoga", "Заезд на коляске", "Плавание в открытой воде", "Run,Ride", "Run\nRide",
			// Spaces inside a name are part of it.
			"Trail  Run", "TrailRun", "Силовая  тренировка", "Weight\u00a0Training",
		];
		for (const name of others) assert.equal(stravaSport(name), "other", JSON.stringify(name));
		// The groups are the ones Garmin's activities are folded into, and no other.
		const all = [...Object.values(GROUPS).flat(), ...others].map(stravaSport);
		assert.deepEqual([...new Set(all)].sort(), ["cycling", "gym", "mind_body", "other", "running", "swimming", "walking_hiking"]);
	});
});

// ---- a FIT file's first message ---------------------------------------------------------------

/** Seconds from the last day of 1989, as FIT counts, for a moment in milliseconds. */
const fitTime = (ms: number) => ms / 1000 - 631065600;

interface FitSpec {
	headerSize?: 12 | 14;
	big?: boolean;
	/** The record header of the first record: 0x40 a definition of local type 0 unless given. */
	first?: number;
	/** The number of the message the first record defines: 0, file_id, unless given. */
	global?: number;
	/** The fields of the message in order: [field number, size in bytes, value]. */
	fields: [number, number, number][];
	/** Developer fields the definition lists after its own, one byte of data each. */
	developerFields?: number;
}

/** A FIT file of one definition and the one data record it defines, laid out as the spec says. */
function buildFit(o: FitSpec): Buffer {
	const first = o.first ?? (o.developerFields ? 0x60 : 0x40);
	const number = (value: number, size: number) => {
		const b = Buffer.alloc(size);
		if (size === 1) b.writeUInt8(value);
		else if (size === 2) o.big ? b.writeUInt16BE(value) : b.writeUInt16LE(value);
		else if (size === 4) o.big ? b.writeUInt32BE(value) : b.writeUInt32LE(value);
		else b.fill(value);
		return b;
	};
	const definition = [Buffer.from([first, 0, o.big ? 1 : 0]), number(o.global ?? 0, 2), Buffer.from([o.fields.length]), ...o.fields.map(([n, size]) => Buffer.from([n, size, size === 4 ? 0x86 : size === 2 ? 0x84 : 0x00]))];
	if (first & 0x20) definition.push(Buffer.from([o.developerFields ?? 0]), ...Array.from({ length: o.developerFields ?? 0 }, (_, i) => Buffer.from([i, 1, 0])));
	const data = [Buffer.from([first & 0x0f]), ...o.fields.map(([, size, value]) => number(value, size)), Buffer.alloc(o.developerFields ?? 0, 0xdd)];
	const body = Buffer.concat([...definition, ...data]);
	const header = Buffer.alloc(o.headerSize ?? 14);
	header[0] = header.length;
	header[1] = 0x20;
	header.writeUInt16LE(2195, 2);
	header.writeUInt32LE(body.length, 4);
	header.write(".FIT", 8, "latin1");
	return Buffer.concat([header, body, Buffer.alloc(2, 0xcc)]);
}

describe("the first message of a FIT file", () => {
	const MADE = Date.parse("2026-05-21T22:10:07Z");
	/** file_id as the watch writes it: serial number, time created, manufacturer, product, number, and the type last. */
	const watchFields = (type: number, seconds: number): [number, number, number][] => [[3, 4, 3_456_789_012], [4, 4, seconds], [1, 2, 1], [2, 2, 4315], [5, 2, 7], [0, 1, type]];

	it("is read in either byte order", () => {
		assert.deepEqual(fitFileId(buildFit({ fields: watchFields(4, fitTime(MADE)) })), { type: 4, createdMs: MADE });
		assert.deepEqual(fitFileId(buildFit({ big: true, fields: watchFields(4, fitTime(MADE)) })), { type: 4, createdMs: MADE });
		assert.deepEqual(fitFileId(buildFit({ big: true, fields: watchFields(32, fitTime(MADE) + 1) })), { type: 32, createdMs: MADE + 1000 });
		// The two byte orders of one moment are different bytes, and each is read as written.
		const little = buildFit({ fields: watchFields(44, 0x01020304 + 0x40000000) });
		const big = buildFit({ big: true, fields: watchFields(44, 0x01020304 + 0x40000000) });
		assert.notDeepEqual(little, big);
		assert.equal(fitFileId(little).createdMs, (0x41020304 + 631065600) * 1000);
		assert.equal(fitFileId(big).createdMs, (0x41020304 + 631065600) * 1000);
	});

	it("is found after a header of 12 bytes as after one of 14", () => {
		for (const big of [false, true]) {
			const short = buildFit({ headerSize: 12, big, fields: watchFields(49, fitTime(MADE)) });
			const long = buildFit({ headerSize: 14, big, fields: watchFields(49, fitTime(MADE)) });
			assert.equal(long.length - short.length, 2);
			assert.deepEqual(fitFileId(short), { type: 49, createdMs: MADE });
			assert.deepEqual(fitFileId(long), { type: 49, createdMs: MADE });
		}
	});

	it("is read past the developer fields its definition may list", () => {
		for (const developerFields of [1, 2, 5]) {
			for (const big of [false, true]) {
				const file = buildFit({ big, developerFields, fields: watchFields(4, fitTime(MADE)) });
				assert.equal(file[14]! & 0x20, 0x20, "the definition says it has developer fields");
				assert.deepEqual(fitFileId(file), { type: 4, createdMs: MADE }, `${developerFields} developer fields`);
			}
		}
		// The flag set and no developer field listed: one byte that says "none".
		assert.deepEqual(fitFileId(buildFit({ first: 0x60, fields: watchFields(4, fitTime(MADE)) })), { type: 4, createdMs: MADE });
	});

	it("without the time field has a type and no time; without the type field a time and no type", () => {
		assert.deepEqual(fitFileId(buildFit({ fields: [[3, 4, 99], [1, 2, 1], [2, 2, 4315], [0, 1, 4]] })), { type: 4 });
		assert.deepEqual(fitFileId(buildFit({ fields: [[0, 1, 68]] })), { type: 68 });
		assert.deepEqual(fitFileId(buildFit({ big: true, fields: [[3, 4, 99], [4, 4, fitTime(MADE)], [1, 2, 1]] })), { createdMs: MADE });
		assert.deepEqual(fitFileId(buildFit({ fields: [[3, 4, 99], [1, 2, 1]] })), {});
		assert.deepEqual(fitFileId(buildFit({ fields: [] })), {});
	});

	it("with a time of 0xffffffff, 'not set', has no time (335 real files: the watch's type 41)", () => {
		for (const big of [false, true]) assert.deepEqual(fitFileId(buildFit({ big, fields: watchFields(41, 0xffffffff) })), { type: 41 });
		// A time below 0x10000000 counts seconds since the device was switched on; it is no date either.
		assert.deepEqual(fitFileId(buildFit({ fields: watchFields(4, 3600) })), { type: 4 });
		assert.deepEqual(fitFileId(buildFit({ fields: watchFields(4, 0) })), { type: 4 });
		assert.deepEqual(fitFileId(buildFit({ big: true, fields: watchFields(4, 0x0fffffff) })), { type: 4 });
		// The latest moment that can be written is one.
		assert.deepEqual(fitFileId(buildFit({ fields: watchFields(4, 0xfffffffe) })), { type: 4, createdMs: (0xfffffffe + 631065600) * 1000 });
	});

	it("says nothing when the first record is data, a record with a compressed time stamp, or the definition of another message", () => {
		const fields = watchFields(4, fitTime(MADE));
		assert.deepEqual(fitFileId(buildFit({ fields })), { type: 4, createdMs: MADE }, "the file is in order before its first byte is changed");
		assert.deepEqual(fitFileId(buildFit({ first: 0x00, fields })), {}, "a data record");
		assert.deepEqual(fitFileId(buildFit({ first: 0x0f, fields })), {}, "a data record of local type 15");
		for (const first of [0x80, 0x9f, 0xc0, 0xc5, 0xe0, 0xff]) assert.deepEqual(fitFileId(buildFit({ first, fields })), {}, `a compressed time stamp header 0x${first.toString(16)}`);
		for (const global of [1, 18, 49, 0x0100, 0xff00, 0xffff]) {
			for (const big of [false, true]) assert.deepEqual(fitFileId(buildFit({ big, global, fields })), {}, `the definition of message ${global}`);
		}
		// A definition of local type 5 is as good as one of local type 0.
		assert.deepEqual(fitFileId(buildFit({ first: 0x45, fields })), { type: 4, createdMs: MADE });
	});

	it("cut at any length never throws and never says a type or a time the whole file does not have", () => {
		const specs: [string, FitSpec, { type?: number; createdMs?: number }][] = [
			["as the watch writes it", { fields: watchFields(4, fitTime(MADE)) }, { type: 4, createdMs: MADE }],
			["big-endian with a 12-byte header", { big: true, headerSize: 12, fields: watchFields(32, fitTime(MADE)) }, { type: 32, createdMs: MADE }],
			["with developer fields", { developerFields: 3, fields: watchFields(49, fitTime(MADE)) }, { type: 49, createdMs: MADE }],
			["with the type first", { fields: [[0, 1, 4], [3, 4, 99], [4, 4, fitTime(MADE)]] }, { type: 4, createdMs: MADE }],
			["with nothing but a type", { headerSize: 12, fields: [[0, 1, 73]] }, { type: 73 }],
			["with a time that is not set", { fields: watchFields(41, 0xffffffff) }, { type: 41 }],
		];
		for (const [what, spec, whole] of specs) {
			const file = buildFit(spec);
			assert.deepEqual(fitFileId(file), whole, what);
			for (let length = 0; length <= file.length; length++) {
				// A copy of its own, so nothing beyond the cut can be read by mistake.
				const cut = Buffer.from(file.subarray(0, length));
				let got: { type?: number; createdMs?: number } = {};
				assert.doesNotThrow(() => void (got = fitFileId(cut)), `${what}, cut after ${length} bytes`);
				assert.ok(got.type === undefined || got.type === whole.type, `${what}, cut after ${length} bytes: type ${got.type}`);
				assert.ok(got.createdMs === undefined || got.createdMs === whole.createdMs, `${what}, cut after ${length} bytes: time ${got.createdMs}`);
				if (length < (spec.headerSize ?? 14)) assert.deepEqual(got, {}, `${what}: nothing but a piece of the header`);
			}
		}
	});

	it("says nothing for what only begins like a FIT file, or is one inside something else", () => {
		const file = buildFit({ fields: [[0, 1, 4], [4, 4, fitTime(MADE)]] });
		const notFit = Buffer.from(file);
		notFit.write(".FIX", 8, "latin1");
		assert.deepEqual(fitFileId(notFit), {});
		assert.deepEqual(fitFileId(Buffer.concat([Buffer.from("x"), file])), {}, "one byte before the header");
		assert.deepEqual(fitFileId(Buffer.from(".FIT")), {});
		assert.deepEqual(fitFileId(Buffer.alloc(0)), {});
		assert.deepEqual(fitFileId(Buffer.alloc(64)), {});
		assert.deepEqual(fitFileId(Buffer.alloc(64, 0xff)), {});
	});
});

// ---- the files of Garmin's export ---------------------------------------------------------------

/** Addresses of every make: what stands before the @ is the account holder's to choose. */
const ADDRESSES = [
	"someone@example.com",
	"some_one@example.com",
	"first_middle_last@example.com",
	"_someone_@example.com",
	"first.last@example.com",
	"first+tag@example.com",
	"user99@example.com",
	"0123456789@example.com",
	"a.b-c+d_e.9@mail.sub-domain.example.co.uk",
	"o'brien@example.com",
	"UPPER.Case@Example.COM",
	"юрий_иванов@почта.рф",
];

describe("the kind of a file in Garmin's export", () => {
	// One name of each sort a Garmin export has in the folders that are imported, with an invented
	// address, account number, dates and stamps, and the kind it must give.
	const REAL: [string, string][] = [
		["DI-ATP/Garmin_Coach_Pause_History.json", "Garmin_Coach_Pause_History"],
		["DI-Connect-Aggregator/HydrationLogFile_2023-01-16_2023-04-26.json", "HydrationLogFile"],
		["DI-Connect-Aggregator/UDSFile_2025-03-03_2025-06-11.json", "UDSFile"],
		["DI-Connect-Fitness/someone@example.com_601_summarizedActivities.json", "summarizedActivities"],
		["DI-Connect-Fitness/someone@example.com_gear.json", "gear"],
		["DI-Connect-Fitness/someone@example.com_personalRecord.json", "personalRecord"],
		["DI-Connect-Fitness/someone@example.com_trainingPlan.json", "trainingPlan"],
		["DI-Connect-Fitness/someone@example.com_weekly_training_report.json", "weekly_training_report"],
		["DI-Connect-Fitness/someone@example.com_workout.json", "workout"],
		["DI-Connect-Health-ECG/Health_Uploaded_ECG_Details_1776158838.json", "Health_Uploaded_ECG_Details"],
		["DI-Connect-Metrics/ActivityVo2Max_20241112_20250220_123456789.json", "ActivityVo2Max"],
		["DI-Connect-Metrics/CyclingAbility_20250612_20250920_123456789.json", "CyclingAbility"],
		["DI-Connect-Metrics/EnduranceScore_20250304_20250612_123456789.json", "EnduranceScore"],
		["DI-Connect-Metrics/HillScore_20250304_20250612_123456789.json", "HillScore"],
		["DI-Connect-Metrics/MetricsAcuteTrainingLoad_20250612_20250920_123456789.json", "MetricsAcuteTrainingLoad"],
		["DI-Connect-Metrics/MetricsHeatAltitudeAcclimation_20250612_20250920_123456789.json", "MetricsHeatAltitudeAcclimation"],
		["DI-Connect-Metrics/MetricsMaxMetData_20230610_20230918_123456789.json", "MetricsMaxMetData"],
		["DI-Connect-Metrics/RunRacePredictions_20220103_20220413_123456789.json", "RunRacePredictions"],
		["DI-Connect-Metrics/RunningTolerance_20250612_20250920_123456789.json", "RunningTolerance"],
		["DI-Connect-Metrics/RunningToleranceHistory_20250304_20250612_123456789.json", "RunningToleranceHistory"],
		["DI-Connect-Metrics/TrainingHistory_20220413_20220722_123456789.json", "TrainingHistory"],
		["DI-Connect-Metrics/TrainingReadinessDTO_20250304_20250612_123456789.json", "TrainingReadinessDTO"],
		["DI-Connect-Routing/someone@example.com_courses_1767312000417.json", "courses"],
		["DI-Connect-Routing/someone@example.com_pacebands_1767312000340.json", "pacebands"],
		["DI-Connect-User/CalendarItems.json", "CalendarItems"],
		["DI-Connect-User/UserGoal_2022-02-07_2022-05-18.json", "UserGoal"],
		["DI-Connect-Wellness/123456789_LifestyleLogging.json", "LifestyleLogging"],
		["DI-Connect-Wellness/123456789_bioMetrics_latest.json", "bioMetrics_latest"],
		["DI-Connect-Wellness/123456789_fitnessAgeData.json", "fitnessAgeData"],
		["DI-Connect-Wellness/123456789_heartRateZones.json", "heartRateZones"],
		["DI-Connect-Wellness/123456789_powerZones.json", "powerZones"],
		["DI-Connect-Wellness/123456789_userBioMetricProfileData.json", "userBioMetricProfileData"],
		["DI-Connect-Wellness/123456789_userBioMetrics.json", "userBioMetrics"],
		["DI-Connect-Wellness/123456789_wellnessActivities.json", "wellnessActivities"],
		["DI-Connect-Wellness/2024-08-05_2026-01-03_123456789_nutritionLogs.json", "nutritionLogs"],
		["DI-Connect-Wellness/2025-03-04_2025-06-12_123456789_sleepData.json", "sleepData"],
		["DI-Connect-Wellness/2025-06-09_2025-09-17_123456789_healthStatusData.json", "healthStatusData"],
	];

	it("every sort of file of the real export gives a kind of its own: its name without dates, ids and the address", () => {
		for (const [path, kind] of REAL) {
			assert.equal(garminKind(`DI_CONNECT/${path}`), kind, path);
			assert.equal(garminKind(path.split("/")[1]!), kind, "the folders before the name do not matter");
		}
		const kinds = REAL.map(([path]) => garminKind(`DI_CONNECT/${path}`));
		assert.equal(new Set(kinds).size, 37, "no two sorts of file share a kind");
		for (const kind of kinds) {
			assert.match(kind, /^[A-Za-z][A-Za-z0-9]*(_[A-Za-z][A-Za-z0-9]*)*$/, `${kind}: words joined by underscores, none of them a number`);
			assert.doesNotMatch(kind, /@|\.json|\d{4}/, kind);
		}
	});

	it("files of one sort give one kind, whatever their dates, their part and the account's number", () => {
		const same: [string, string[]][] = [
			["TrainingHistory", ["TrainingHistory_20220413_20220722_123456789.json", "TrainingHistory_20230610_20230918_123456789.json", "TrainingHistory_20230610_20230918_7.json", "TrainingHistory_19991231_20000101_99999999999.json"]],
			["UDSFile", ["UDSFile_2025-03-03_2025-06-11.json", "UDSFile_2024-03-10_2024-06-18.json", "UDSFile_2019-12-31_2020-01-01.json"]],
			["sleepData", ["2025-03-04_2025-06-12_123456789_sleepData.json", "2024-04-22_2024-07-31_123456789_sleepData.json", "2024-04-22_2024-07-31_5_sleepData.json"]],
			["summarizedActivities", ["someone@example.com_601_summarizedActivities.json", "someone@example.com_301_summarizedActivities.json", "someone@example.com_1_summarizedActivities.json", "a.b-c+d@mail.example.org_1001_summarizedActivities.json", "someone@example.com_0_summarizedActivities.JSON"]],
			["courses", ["someone@example.com_courses_1767312000417.json", "other@example.com_courses_1.json"]],
			["Health_Uploaded_ECG_Details", ["Health_Uploaded_ECG_Details_1776158838.json", "Health_Uploaded_ECG_Details_2.json"]],
			["bioMetrics_latest", ["123456789_bioMetrics_latest.json", "5_bioMetrics_latest.json"]],
		];
		for (const [kind, names] of same) for (const name of names) assert.equal(garminKind(`DI_CONNECT/DI-Connect-Any/${name}`), kind, name);
		// Sorts whose names differ only by an ending stay apart.
		assert.notEqual(garminKind("RunningTolerance_20250612_20250920_1.json"), garminKind("RunningToleranceHistory_20250612_20250920_1.json"));
		assert.notEqual(garminKind("1_userBioMetrics.json"), garminKind("1_userBioMetricProfileData.json"));
		assert.notEqual(garminKind("1_bioMetrics_latest.json"), garminKind("1_userBioMetrics.json"));
	});

	it("the kinds the import and its views look for are kinds real files give", () => {
		const real = new Set(REAL.map(([, kind]) => kind));
		// Where the import itself reads a kind by name: the day of a record, and the comparison with the API.
		for (const kind of ["summarizedActivities", "fitnessAgeData", "userBioMetrics", "Health_Uploaded_ECG_Details", "personalRecord", "UDSFile", "sleepData"]) assert.ok(real.has(kind), kind);
		const byView = new Map<string, string>();
		for (const [view, sql] of Object.entries(IMPORT_VIEWS)) for (const m of sql.matchAll(/source = 'garmin_export' AND kind = '([^']+)'/g)) byView.set(m[1]!, view);
		assert.ok(byView.size >= 10, `the views read ${byView.size} kinds: ${[...byView.keys()].join(", ")}`);
		for (const [kind, view] of byView) assert.ok(real.has(kind), `${view} reads the kind ${kind}, which no file of the real export gives`);
	});

	it("a name of nothing but numbers keeps its name, so that it still has a kind", () => {
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Metrics/20260101_20260410_123456789.json"), "20260101_20260410_123456789");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Wellness/2026-01-01.json"), "2026-01-01");
		assert.equal(garminKind("plain"), "plain");
	});

	it("an address with an underscore in it leaves nothing of itself in the kind", () => {
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Fitness/some_one@example.com_601_summarizedActivities.json"), "summarizedActivities");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Fitness/first_middle_last@example.com_personalRecord.json"), "personalRecord");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Routing/_someone_@example.com_courses_1767312000417.json"), "courses");
	});

	it("every sort of file that carries the address gives its kind whatever the address is made of", () => {
		const carrying = REAL.filter(([path]) => path.includes("someone@example.com"));
		assert.equal(carrying.length, 8, "the eight sorts of file Garmin names with the address in front");
		for (const address of ADDRESSES) {
			for (const [path, kind] of carrying) {
				const renamed = path.replace("someone@example.com", address);
				assert.equal(garminKind(`DI_CONNECT/${renamed}`), kind, renamed);
				assert.equal(garminKind(renamed.split("/")[1]!), kind, `${renamed}, by its name alone`);
			}
		}
	});

	it("a name that is nothing but the address has the kind 'unnamed', and what follows the address is its name", () => {
		for (const address of ADDRESSES) {
			assert.equal(garminKind(`DI_CONNECT/DI-Connect-Fitness/${address}.json`), "unnamed", address);
			assert.equal(garminKind(`DI_CONNECT/DI-Connect-Fitness/${address}_.json`), "unnamed", `${address} and its underscore`);
			assert.equal(garminKind(address), "unnamed", `${address}, bare`);
			// Numbers alone after the address are a name of nothing but numbers: kept, without the address.
			assert.equal(garminKind(`DI_CONNECT/DI-Connect-Fitness/${address}_123.json`), "123", address);
			assert.equal(garminKind(`DI_CONNECT/DI-Connect-Fitness/${address}_2026-01-01_2026-04-10.json`), "2026-01-01_2026-04-10", address);
		}
		// A file without any name at all has a kind too.
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Fitness/.json"), "unnamed");
		assert.equal(garminKind(""), "unnamed");
	});
});

// ---- the account's address ---------------------------------------------------------------

describe("the account's address taken out of names and messages", () => {
	it("goes as a whole, with the underscore after it, whatever stands before the @: in a bare name, in a path, behind '!/', inside brackets", () => {
		for (const address of ADDRESSES) {
			const cases: [string, string][] = [
				// A bare name, as the watch's files are called inside the uploaded-files zips.
				[`${address}_123.fit`, "123.fit"],
				[`${address}_601_summarizedActivities.json`, "601_summarizedActivities.json"],
				// A path inside the export.
				[`DI_CONNECT/DI-Connect-Fitness/${address}_gear.json`, "DI_CONNECT/DI-Connect-Fitness/gear.json"],
				[`DI_CONNECT/DI-Connect-Routing/${address}_courses_1767312000417.json`, "DI_CONNECT/DI-Connect-Routing/courses_1767312000417.json"],
				// A file inside a zip of the export, as its path is stored: <outer zip>!/<inner name>.
				[`DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/${address}_123.fit`, "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/123.fit"],
				// A refusal that names the part, and quotes the zip reader in brackets.
				[
					`DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/${address}_111.fit in the export cannot be read (damaged zip: ${address}_111.fit does not match its checksum)`,
					"DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/111.fit in the export cannot be read (damaged zip: 111.fit does not match its checksum)",
				],
				[`DI_CONNECT/DI-Connect-Fitness/${address}_1_summarizedActivities.json in the export is not readable JSON`, "DI_CONNECT/DI-Connect-Fitness/1_summarizedActivities.json in the export is not readable JSON"],
				// Right inside brackets, and as the last word before one.
				[`(${address}_111.fit)`, "(111.fit)"],
				[`(damaged zip: the file of ${address})`, "(damaged zip: the file of )"],
				// In the middle of a sentence the words after it stay.
				[`the export of ${address} was read on Monday`, "the export of  was read on Monday"],
			];
			for (const [text, expected] of cases) {
				assert.equal(withoutAddress(text), expected, text);
				assert.doesNotMatch(withoutAddress(text), /@/, text);
			}
		}
	});

	it("text without an address comes back as it was", () => {
		const texts = [
			"",
			" ",
			"plain text",
			"DI_CONNECT/DI-Connect-Metrics/TrainingHistory_20220413_20220722_123456789.json",
			"DI_CONNECT/DI-Connect-Wellness/2025-03-04_2025-06-12_123456789_sleepData.json in the export is not readable JSON",
			"DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/123.fit in the export cannot be read (damaged zip: 123.fit does not match its checksum)",
			"activities.csv, row 7 names the file activities/123.fit.gz, which cannot be read (incorrect header check)",
			"under_scores_ and (brackets) and a/path and a zip!/inner name.fit",
			"__leading and trailing__",
			"example.com_1.fit",
			"line one\nline two\ttabbed",
		];
		for (const text of texts) assert.equal(withoutAddress(text), text, JSON.stringify(text));
	});

	it("a name that is nothing but the address leaves nothing, and what stands around it stays", () => {
		for (const address of ADDRESSES) {
			assert.equal(withoutAddress(address), "", address);
			assert.equal(withoutAddress(`${address}_`), "", `${address} and its underscore`);
			assert.equal(withoutAddress(`DI_CONNECT/DI-Connect-User/${address}`), "DI_CONNECT/DI-Connect-User/", address);
			assert.equal(withoutAddress(`UploadedFiles_0-_Part1.zip!/${address}`), "UploadedFiles_0-_Part1.zip!/", address);
			assert.equal(withoutAddress(`(${address})`), "()", address);
			assert.equal(withoutAddress(` ${address} `), "  ", address);
		}
	});

	it("every address in a text goes, on every line of it", () => {
		assert.equal(withoutAddress("someone@example.com_1.fit and other_one@example.org_2.fit"), "1.fit and 2.fit");
		assert.equal(withoutAddress("a@b.c_1.fit, d_e@f.g_2.fit, h+i@j.k_3.fit"), "1.fit, 2.fit, 3.fit");
		assert.equal(withoutAddress("first some_one@example.com_1.fit\nthen some_one@example.com_2.fit\r\nand\tsome_one@example.com_3.fit"), "first 1.fit\nthen 2.fit\r\nand\t3.fit");
		assert.equal(withoutAddress("x.zip!/a_b@c.d_1.fit in the export cannot be read (damaged zip: a_b@c.d_1.fit cannot be unpacked (invalid block type))"), "x.zip!/1.fit in the export cannot be read (damaged zip: 1.fit cannot be unpacked (invalid block type))");
	});

	it("only one underscore goes with the address, and only the one right after it", () => {
		assert.equal(withoutAddress("someone@example.com__two.fit"), "_two.fit");
		assert.equal(withoutAddress("someone@example.com_a_b_c.json"), "a_b_c.json");
		assert.equal(withoutAddress("DI-Connect-Fitness/some_one@example.com_weekly_training_report.json"), "DI-Connect-Fitness/weekly_training_report.json");
	});
});

describe("the records of a file in Garmin's export", () => {
	it("a list wrapped in an object of one key is unwrapped: one record, many, or none", () => {
		// The real export wraps three of its kinds like this: personalRecords, summarizedActivitiesExport, weeklyTrainingReportExport.
		const one = { activityId: 1, name: "a" };
		const two = { activityId: 2, name: "b" };
		assert.deepEqual(garminRecords([{ summarizedActivitiesExport: [one] }]), [one]);
		assert.deepEqual(garminRecords([{ summarizedActivitiesExport: [one, two] }]), [one, two]);
		assert.deepEqual(garminRecords([{ summarizedActivitiesExport: [] }]), [], "a wrapped list of none holds no record");
		assert.deepEqual(garminRecords([{ anyNameAtAll: [{}] }]), [{}]);
		// The records are the file's own objects, not copies with anything added or dropped.
		const records = garminRecords([{ personalRecords: [one, two] }]);
		assert.equal(records[0], one);
		assert.equal(records[1], two);
		// A record that itself holds one list is not unwrapped a second time.
		assert.deepEqual(garminRecords([{ weeklyTrainingReportExport: [{ reports: [{ week: 1 }] }] }]), [{ reports: [{ week: 1 }] }]);
	});

	it("a wrapped list of anything but objects is not a list of records: the object is the one record", () => {
		for (const record of [{ values: [1, 2, 3] }, { names: ["a", "b"] }, { mixed: [{ id: 1 }, 2] }, { mixed: [{ id: 1 }, null] }, { nested: [[{ id: 1 }]] }, { flags: [true] }]) {
			const got = garminRecords([record]);
			assert.equal(got.length, 1, JSON.stringify(record));
			assert.equal(got[0], record);
		}
	});

	it("an object with one key that is not a list is one record, in a list or by itself", () => {
		for (const record of [{ only: "text" }, { only: 5 }, { only: null }, { only: { inner: [{ id: 1 }] } }, { only: true }]) {
			assert.deepEqual(garminRecords([record]), [record], JSON.stringify(record));
			assert.deepEqual(garminRecords(record), [record], JSON.stringify(record));
		}
		// Only a list of one object is a wrapper. The same object by itself, or beside another, is a record.
		const wrapper = { personalRecords: [{ id: 1 }, { id: 2 }] };
		assert.deepEqual(garminRecords(wrapper), [wrapper]);
		assert.deepEqual(garminRecords([wrapper, wrapper]), [wrapper, wrapper]);
		assert.deepEqual(garminRecords([wrapper, { personalRecords: [] }]), [wrapper, { personalRecords: [] }]);
	});

	it("an empty list has no records, a list of one empty object has one (the real gear file), and what is no list is one record", () => {
		assert.deepEqual(garminRecords([]), []);
		assert.deepEqual(garminRecords([{}]), [{}]);
		assert.deepEqual(garminRecords([{}, {}]), [{}, {}]);
		assert.deepEqual(garminRecords({}), [{}]);
		assert.deepEqual(garminRecords(null), [null]);
		assert.deepEqual(garminRecords("text"), ["text"]);
		assert.deepEqual(garminRecords(0), [0]);
		assert.deepEqual(garminRecords([null]), [[null]]);
		assert.deepEqual(garminRecords([{ a: 1 }, null]), [[{ a: 1 }, null]], "a list with one thing that is no object is one record as it stands");
		assert.deepEqual(garminRecords([[{ a: 1 }]]), [[[{ a: 1 }]]], "a list in a list is not a wrapper");
	});

	it("every record of a file is given once and in the file's order", () => {
		const list = Array.from({ length: 50 }, (_, i) => ({ calendarDate: `2026-03-${String((i % 28) + 1).padStart(2, "0")}`, n: i }));
		assert.deepEqual(garminRecords(list), list);
		assert.deepEqual(garminRecords([{ wrapped: list }]), list);
		assert.deepEqual(garminRecords(JSON.parse(JSON.stringify([{ wrapped: list }]))), list);
	});

	it("a number kept as its digits is a value like any number, never a record: lists of such numbers are not taken apart", () => {
		const big = "12345678901234567890";
		const records = (text: string) => JSON.stringify(garminRecords(parseExact(text)));
		// A list of numbers is one record as it stands, also when the numbers are too large for a JavaScript number.
		assert.equal(records("[1,2]"), "[[1,2]]");
		assert.equal(records(`[${big}]`), `[[${big}]]`);
		assert.equal(records(`[${big},${big}]`), `[[${big},${big}]]`);
		assert.equal(records(`[{"a":1},${big}]`), `[[{"a":1},${big}]]`);
		// A wrapped list of such numbers is not a list of records: the object is the record.
		assert.equal(records(`[{"values":[${big}]}]`), `[{"values":[${big}]}]`);
		assert.equal(records(`[{"values":[{"id":1},${big}]}]`), `[{"values":[{"id":1},${big}]}]`);
		// A record keeps the digits of what it holds, wrapped or not.
		assert.equal(records(`[{"summarizedActivitiesExport":[{"activityId":1,"uuidMsb":-${big}},{"activityId":2,"uuidLsb":${big}}]}]`), `[{"activityId":1,"uuidMsb":-${big}},{"activityId":2,"uuidLsb":${big}}]`);
		assert.equal(records(`[{"uuidMsb":${big}},{"uuidLsb":${big}}]`), `[{"uuidMsb":${big}},{"uuidLsb":${big}}]`);
		assert.equal(records(big), `[${big}]`, "a file that is one such number is one record");
	});
});

// ---- numbers kept as they were written ---------------------------------------------------------------

describe("JSON read without rounding: a whole number too large for a JavaScript number keeps its digits", () => {
	/** Whole numbers a double cannot hold as written, or holds only by luck: from 2^53 up, either way from zero. */
	const BIG = [
		"9007199254740993",
		"-9007199254740993",
		"9223372036854775807",
		"-9223372036854775808",
		"-8286627693859718627",
		"18446744073709551615",
		"18446744073709551616",
		"1000000000000000000000",
		"123456789012345678901234567890",
		"9".repeat(400),
	];

	it("a whole number beyond 2^53 comes back digit for digit through parseExact and JSON.stringify", () => {
		for (const digits of BIG) {
			const value = parseExact(digits);
			assert.equal(JSON.stringify(value), digits);
			assert.ok(isRawNumber(value), digits);
			assert.notEqual(typeof value, "number", `${digits} is not a JavaScript number any more`);
			// JSON.parse is what loses them: this is what the reader is for.
			assert.notEqual(JSON.stringify(JSON.parse(digits)), digits, `${digits} would have come through JSON.parse unharmed`);
			// The same inside a record, the way Garmin writes the halves of an activity's uuid.
			const text = `{"activityId":98765432101,"uuidMsb":${digits},"name":"Run"}`;
			assert.equal(JSON.stringify(parseExact(text)), text);
		}
		// 2^53 itself, which a double holds: its digits are the same either way.
		for (const digits of ["9007199254740992", "-9007199254740992"]) assert.equal(JSON.stringify(parseExact(digits)), digits);
	});

	it("a whole number beyond 2^53 comes back digit for digit through canonical", () => {
		for (const digits of BIG) {
			assert.equal(canonical(parseExact(digits)), digits);
			assert.equal(canonical(parseExact(`{"uuidMsb":${digits}}`)), `{"uuidMsb":${digits}}`);
			assert.equal(canonical(parseExact(`[${digits},1]`)), `[${digits},1]`);
		}
		for (const digits of ["9007199254740992", "-9007199254740992"]) assert.equal(canonical(parseExact(digits)), digits);
	});

	it("whole numbers a double holds exactly are plain numbers, up to 2^53 - 1 either way", () => {
		// Activity ids, account numbers, moments in milliseconds: everything the import does sums with.
		for (const n of [0, 1, -1, 42, 601, 123456789, 98765432101, 1767312000417, 4_102_444_800_000, 9007199254740991, -9007199254740991]) {
			const value = parseExact(String(n));
			assert.equal(typeof value, "number", String(n));
			assert.equal(value, n);
			assert.equal(isRawNumber(value), false, String(n));
			assert.deepEqual(parseExact(`{"activityId":${n},"list":[${n}]}`), { activityId: n, list: [n] });
		}
		assert.equal(Number.MAX_SAFE_INTEGER, 9007199254740991);
	});

	it("a number written with a fraction or an exponent is what JSON.parse gives, however large", () => {
		const texts = [
			"1.0", "1.5", "-0.25", "0.1", "3.14159", "1e3", "1E3", "1e+3", "1e-7", "-2.5e10", "1e21", "1.7976931348623157e308", "5e-324",
			// Large and written with a point or an exponent: rounded as JSON.parse rounds, not kept.
			"12345678901234567890.0", "12345678901234567890.5", "9007199254740993.0", "9007199254740993e0", "123456789012345678901234567890e-10", "0.12345678901234567890123456789",
			// Beyond any double.
			"1e400", "-1e400",
			// Zero with a sign.
			"-0", "-0.0", "0e0",
		];
		for (const text of texts) {
			const value = parseExact(text);
			assert.equal(typeof value, "number", text);
			assert.ok(Object.is(value, JSON.parse(text)), `${text}: ${String(value)} is not what JSON.parse gives (${String(JSON.parse(text))})`);
			assert.equal(isRawNumber(value), false, text);
			assert.equal(JSON.stringify(parseExact(`[${text}]`)), JSON.stringify(JSON.parse(`[${text}]`)), text);
		}
		assert.ok(Object.is(parseExact("-0"), -0), "negative zero stays negative zero");
	});

	it("a big whole number inside lists and nested objects keeps its digits, and all around it is what JSON.parse gives", () => {
		const text = '{"a":[1,{"uuidMsb":-8286627693859718627,"uuidLsb":9223372036854775807,"name":"Run","ok":true,"none":null}],"b":[[18446744073709551615],[],{}],"c":{"d":{"e":[0.5,12345678901234567890,"12345678901234567890"]}},"f":1.5}';
		const value = parseExact(text) as { a: [number, Record<string, unknown>]; b: unknown[][]; c: { d: { e: unknown[] } }; f: number };
		assert.equal(JSON.stringify(value), text);
		// The numbers that were kept are exactly the three that had to be.
		assert.deepEqual([isRawNumber(value.a[1].uuidMsb), isRawNumber(value.a[1].uuidLsb), isRawNumber(value.b[0]![0]), isRawNumber(value.c.d.e[1])], [true, true, true, true]);
		assert.deepEqual([value.a[0], value.a[1].name, value.a[1].ok, value.a[1].none, value.b[1], value.b[2], value.c.d.e[0], value.c.d.e[2], value.f], [1, "Run", true, null, [], {}, 0.5, "12345678901234567890", 1.5]);
		assert.deepEqual(Object.keys(value.a[1]), ["uuidMsb", "uuidLsb", "name", "ok", "none"], "the fields stay in the order they were written");
		// Spaces and line breaks around a number are not part of it.
		assert.equal(JSON.stringify(parseExact(' [ 12345678901234567890 ,\n\t-9223372036854775808\n] ')), "[12345678901234567890,-9223372036854775808]");
	});

	it("canonical sorts the keys around a big whole number, at every depth, and leaves its digits alone", () => {
		const value = parseExact('{"z":1,"big":12345678901234567890,"a":{"y":2,"x":98765432109876543210},"l":[3,12345678901234567891,{"k":-12345678901234567892,"b":null}]}');
		assert.equal(canonical(value), '{"a":{"x":98765432109876543210,"y":2},"big":12345678901234567890,"l":[3,12345678901234567891,{"b":null,"k":-12345678901234567892}],"z":1}');
		// A list keeps its order: only keys are sorted.
		assert.equal(canonical(parseExact("[3,12345678901234567890,1,-12345678901234567890]")), "[3,12345678901234567890,1,-12345678901234567890]");
		// What canonical writes is JSON that reads back to the same thing.
		assert.equal(canonical(parseExact(canonical(value))), canonical(value));
	});

	it("two texts that differ only in the order of their fields give one canonical text; a big number that differs in its last digit gives another", () => {
		const one = '{"activityId":98765432101,"uuidMsb":-8286627693859718627,"uuidLsb":9223372036854775807,"splits":[{"n":1,"id":12345678901234567890},{"n":2}]}';
		const other = ' {\n "uuidLsb" : 9223372036854775807,\n "splits" : [ { "id" : 12345678901234567890, "n" : 1 }, { "n" : 2 } ],\n "uuidMsb" : -8286627693859718627,\n "activityId" : 98765432101\n} ';
		assert.notEqual(one, other);
		assert.equal(canonical(parseExact(one)), canonical(parseExact(other)));
		assert.equal(canonical(parseExact(one)), '{"activityId":98765432101,"splits":[{"id":12345678901234567890,"n":1},{"n":2}],"uuidLsb":9223372036854775807,"uuidMsb":-8286627693859718627}');
		// The order of a list is part of what it says.
		assert.notEqual(canonical(parseExact("[12345678901234567890,1]")), canonical(parseExact("[1,12345678901234567890]")));
		// Two halves of a uuid that JSON.parse rounds to one number are two records here.
		const last = (digit: number) => `{"uuidLsb":922337203685477580${digit}}`;
		assert.equal(JSON.stringify(JSON.parse(last(7))), JSON.stringify(JSON.parse(last(6))), "JSON.parse cannot tell them apart");
		assert.notEqual(canonical(parseExact(last(7))), canonical(parseExact(last(6))));
		assert.equal(canonical(parseExact(last(6))), last(6));
	});

	it("isRawNumber is false for every ordinary value, also for an object that only looks like such a number", () => {
		const ordinary: unknown[] = [
			0, 1, -1, 1.5, 2 ** 53, 2 ** 64, 1e300, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER,
			"", "1", "12345678901234567890", "rawJSON",
			null, undefined, true, false,
			[], [1], ["12345678901234567890"], {}, { rawJSON: "1" }, { rawJSON: "12345678901234567890" }, Object.freeze({ rawJSON: "12345678901234567890" }), Object.create(null),
			10n, 12345678901234567890n, Symbol("rawJSON"), () => 1, new Date(0), new Map(), /1/,
		];
		for (const value of ordinary) assert.equal(isRawNumber(value), false, typeof value === "symbol" ? "a symbol" : typeof value === "bigint" ? `${value}n` : JSON.stringify(value) ?? String(value));
		// Everything parseExact gives for texts without a big whole number is ordinary, however deep one looks.
		const ordinaryTexts = ['{"rawJSON":"12345678901234567890"}', '{"a":[1,2.5,"3",null,true,{"b":9007199254740991}]}', '"9007199254740993"', "[]", "null"];
		const everyValue = (v: unknown): unknown[] => (v !== null && typeof v === "object" ? [v, ...Object.values(v).flatMap(everyValue)] : [v]);
		for (const text of ordinaryTexts) for (const value of everyValue(parseExact(text))) assert.equal(isRawNumber(value), false, text);
		// A record that happens to have a field called rawJSON is written out as the object it is.
		assert.equal(canonical(parseExact('{"rawJSON":"12345678901234567890"}')), '{"rawJSON":"12345678901234567890"}');
		assert.equal(canonical({ rawJSON: "1" }), '{"rawJSON":"1"}');
		// And it is true for what parseExact kept.
		assert.equal(isRawNumber(parseExact("12345678901234567890")), true);
		assert.equal(isRawNumber((parseExact('{"a":[12345678901234567890]}') as { a: unknown[] }).a[0]), true);
	});

	it("a text of digits stays a text, and a key written in digits stays a key", () => {
		assert.equal(parseExact('"12345678901234567890"'), "12345678901234567890");
		assert.equal(canonical(parseExact('{"id":"12345678901234567890"}')), '{"id":"12345678901234567890"}');
		assert.equal(JSON.stringify(parseExact('{"12345678901234567890":12345678901234567890}')), '{"12345678901234567890":12345678901234567890}');
		assert.notEqual(canonical(parseExact('{"id":"12345678901234567890"}')), canonical(parseExact('{"id":12345678901234567890}')), "a number and the text of its digits are two things");
	});

	it("what is not JSON is refused the way JSON.parse refuses it", () => {
		for (const text of ["", "{not json", "[1,]", "[012345678901234567890]", "[+12345678901234567890]", "12345678901234567890 12345678901234567890", "{'a':1}", "[12345678901234567890"]) {
			assert.throws(() => JSON.parse(text), SyntaxError, `${text} is JSON after all`);
			assert.throws(() => parseExact(text), SyntaxError, text);
		}
	});
});

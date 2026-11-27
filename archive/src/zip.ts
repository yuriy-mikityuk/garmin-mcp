// Reads a zip file held in memory: its list of entries, and the bytes of each on demand.
// Just enough for the account exports: stored or deflated entries, no encryption, no zip64.
// Nothing is ever written to disk, so an entry's name cannot lead anywhere.
import { crc32, inflateRawSync } from "node:zlib";

export interface ZipEntry {
	/** The path inside the zip, with forward slashes. */
	name: string;
	/** Size of the unpacked content. */
	size: number;
	/** Unpacks the entry. Throws a ZipError when it cannot be unpacked or is not what the zip recorded. */
	read(): Buffer;
}

export class ZipError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ZipError";
	}
}

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const DIGITAL_SIGNATURE = 0x05054b50;

export function readZip(buf: Buffer): ZipEntry[] {
	// The end record sits at the very end, after an optional comment of up to 64 KB. The comment may
	// hold any bytes, also the four that mark an end record, so the record wanted is the one whose
	// comment reaches exactly to the end of the file. Failing that (bytes added after the zip), the last one.
	let end = -1;
	let last = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
		if (buf.readUInt32LE(i) !== END_OF_DIRECTORY) continue;
		if (last < 0) last = i;
		if (i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
			end = i;
			break;
		}
	}
	if (end < 0) end = last;
	if (end < 0) throw new ZipError("not a zip file");
	const count = buf.readUInt16LE(end + 10);
	let o = buf.readUInt32LE(end + 16);
	if (count === 0xffff || o === 0xffffffff) throw new ZipError("this zip is in the zip64 format, which is not supported");
	const directoryEnd = o + buf.readUInt32LE(end + 12);
	const entries: ZipEntry[] = [];
	for (let i = 0; i < count; i++) {
		if (o + 46 > buf.length || buf.readUInt32LE(o) !== DIRECTORY_ENTRY) throw new ZipError("damaged zip: its directory cannot be read");
		const flags = buf.readUInt16LE(o + 8);
		const method = buf.readUInt16LE(o + 10);
		const sum = buf.readUInt32LE(o + 16);
		const packed = buf.readUInt32LE(o + 20);
		const size = buf.readUInt32LE(o + 24);
		const nameLength = buf.readUInt16LE(o + 28);
		const local = buf.readUInt32LE(o + 42);
		const name = buf.toString("utf8", o + 46, o + 46 + nameLength);
		o += 46 + nameLength + buf.readUInt16LE(o + 30) + buf.readUInt16LE(o + 32);
		if (name.endsWith("/")) continue; // a folder
		if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new ZipError("this zip is in the zip64 format, which is not supported");
		entries.push({
			name,
			size,
			read() {
				if (flags & 1) throw new ZipError(`${name} is encrypted`);
				if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL_HEADER) throw new ZipError(`damaged zip: ${name} cannot be found`);
				// The local header repeats the name and has extra fields of its own length.
				const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
				if (start + packed > buf.length) throw new ZipError(`damaged zip: ${name} is cut short`);
				const data = buf.subarray(start, start + packed);
				let out: Buffer;
				if (method === 0) out = Buffer.from(data);
				else if (method === 8) {
					try {
						// Never more than the directory declares: an entry that would unpack to more is refused, not unpacked.
						out = inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new ZipError(`damaged zip: ${name} unpacks to more than the ${size} bytes its directory declares`);
						throw new ZipError(`damaged zip: ${name} cannot be unpacked (${err instanceof Error ? err.message : String(err)})`);
					}
					// zlib takes no limit of 0: an entry declared empty may still have given one byte.
					if (out.length > size) throw new ZipError(`damaged zip: ${name} unpacks to more than the ${size} bytes its directory declares`);
				} else throw new ZipError(`${name}: compression method ${method} is not supported`);
				if (out.length !== size || crc32(out) !== sum) throw new ZipError(`damaged zip: ${name} does not match its checksum`);
				return out;
			},
		});
	}
	// A digital-signature record may close the directory, after its entries (APPNOTE 4.3.13).
	if (o !== directoryEnd && o + 6 <= buf.length && buf.readUInt32LE(o) === DIGITAL_SIGNATURE) o += 6 + buf.readUInt16LE(o + 4);
	// A directory that goes on after the entries counted holds more than the end record says (a count
	// that wrapped at 65,536, or a damaged end record): reading a part of it is not reading it.
	if (o !== directoryEnd) throw new ZipError("damaged zip: its directory does not hold the number of entries its end record says");
	return entries;
}

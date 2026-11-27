// Builds small account exports for the import tests: a zip writer, a FIT file with nothing but
// its first message, and a Garmin export and a Strava archive laid out like the real ones.
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

/** A zip file with these entries. `store: true` leaves them uncompressed. */
export function makeZip(files: Record<string, string | Uint8Array>, o: { store?: boolean } = {}): Buffer {
	const parts: Buffer[] = [];
	const directory: Buffer[] = [];
	let offset = 0;
	let count = 0;
	for (const [name, content] of Object.entries(files)) {
		const data = Buffer.from(content);
		const folder = name.endsWith("/");
		const method = o.store || folder ? 0 : 8;
		const packed = method === 0 ? data : deflateRawSync(data);
		const nameBytes = Buffer.from(name, "utf8");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc32(data), 14);
		local.writeUInt32LE(packed.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		parts.push(local, nameBytes, packed);
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		entry.writeUInt16LE(20, 6);
		entry.writeUInt16LE(0x0800, 8);
		entry.writeUInt16LE(method, 10);
		entry.writeUInt32LE(crc32(data), 16);
		entry.writeUInt32LE(packed.length, 20);
		entry.writeUInt32LE(data.length, 24);
		entry.writeUInt16LE(nameBytes.length, 28);
		entry.writeUInt32LE(offset, 42);
		directory.push(entry, nameBytes);
		offset += 30 + nameBytes.length + packed.length;
		count++;
	}
	const dir = Buffer.concat(directory);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(count, 8);
	end.writeUInt16LE(count, 10);
	end.writeUInt32LE(dir.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, dir, end]);
}

/** Seconds since the last day of 1989, the way FIT counts time. */
const fitSeconds = (ms: number) => Math.floor(ms / 1000) - 631065600;

/**
 * A FIT file that holds only its first message: the file type and when it was created.
 * `salt` makes two files of the same type and time differ in content.
 */
export function makeFit(type: number, createdMs: number, salt = 0): Buffer {
	const time = Buffer.alloc(4);
	time.writeUInt32LE(fitSeconds(createdMs));
	const serial = Buffer.alloc(4);
	serial.writeUInt32LE(salt);
	const body = Buffer.concat([
		// Definition of local message 0 as file_id (global 0): type (1 byte), serial number (4), time created (4).
		Buffer.from([0x40, 0, 0, 0, 0, 3, 0, 1, 0x00, 3, 4, 0x8c, 4, 4, 0x86]),
		Buffer.from([0x00, type]),
		serial,
		time,
	]);
	const header = Buffer.alloc(14);
	header[0] = 14;
	header[1] = 0x20;
	header.writeUInt16LE(2100, 2);
	header.writeUInt32LE(body.length, 4);
	header.write(".FIT", 8, "latin1");
	return Buffer.concat([header, body, Buffer.alloc(2)]);
}

export const GPX = (firstTime: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="StravaGPX"><metadata><time>${firstTime}</time></metadata><trk><trkseg><trkpt lat="41.3" lon="69.2"><time>${firstTime}</time></trkpt></trkseg></trk></gpx>\n`;

// ---- Garmin's account export -------------------------------------------------

export interface GarminExportParts {
	/** Kind -> records, each written as DI_CONNECT/<folder>/<file>.json the way the real export names them. */
	trainingHistory?: object[];
	readiness?: object[];
	acuteLoad?: object[];
	racePredictions?: object[];
	fitnessAge?: object[];
	healthStatus?: object[];
	bioMetrics?: object[];
	maxMet?: object[];
	hydration?: object[];
	uds?: object[];
	sleep?: object[];
	activities?: object[];
	personalRecords?: object[];
	/** FIT files the watch uploaded, by name. */
	uploaded?: Record<string, Uint8Array>;
	/** Extra entries, by full path inside the zip. */
	extra?: Record<string, string | Uint8Array>;
}

const ADDRESS = "someone@example.com";

/** A zip laid out like Garmin's account export, with the folders that are imported and some that are not. */
export function makeGarminExport(p: GarminExportParts = {}): Buffer {
	const files: Record<string, string | Uint8Array> = {
		"customer_data/customer.json": JSON.stringify({ emailAddress: ADDRESS, firstName: "Someone" }),
		"IT_CONSENT_HISTORY/consentHistory.json": "[]",
		"DI_CONNECT/DI-Connect-User/user_contact.json": JSON.stringify([{ firstName: "Friend", phones: ["+0000000"] }]),
		"DI_CONNECT/DI-Connect-User/user_profile.json": JSON.stringify({ userName: ADDRESS, birthDate: "1990-01-01" }),
		[`DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_PrimaryTrainingBackup_Part1.zip`]: makeZip({ "backup.bin": "x" }),
	};
	const put = (path: string, json: unknown) => {
		files[`DI_CONNECT/${path}`] = JSON.stringify(json);
	};
	if (p.trainingHistory) put("DI-Connect-Metrics/TrainingHistory_20260101_20260410_123456789.json", p.trainingHistory);
	if (p.readiness) put("DI-Connect-Metrics/TrainingReadinessDTO_20260101_20260410_123456789.json", p.readiness);
	if (p.acuteLoad) put("DI-Connect-Metrics/MetricsAcuteTrainingLoad_20260101_20260410_123456789.json", p.acuteLoad);
	if (p.racePredictions) put("DI-Connect-Metrics/RunRacePredictions_20260101_20260410_123456789.json", p.racePredictions);
	if (p.maxMet) put("DI-Connect-Metrics/MetricsMaxMetData_20260101_20260410_123456789.json", p.maxMet);
	if (p.fitnessAge) put("DI-Connect-Wellness/123456789_fitnessAgeData.json", p.fitnessAge);
	if (p.healthStatus) put("DI-Connect-Wellness/2026-01-01_2026-04-10_123456789_healthStatusData.json", p.healthStatus);
	if (p.bioMetrics) put("DI-Connect-Wellness/123456789_userBioMetrics.json", p.bioMetrics);
	if (p.hydration) put("DI-Connect-Aggregator/HydrationLogFile_2026-01-01_2026-04-10.json", p.hydration);
	if (p.uds) put("DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json", p.uds);
	if (p.sleep) put("DI-Connect-Wellness/2026-01-01_2026-04-10_123456789_sleepData.json", p.sleep);
	if (p.activities) put(`DI-Connect-Fitness/${ADDRESS}_1_summarizedActivities.json`, [{ summarizedActivitiesExport: p.activities }]);
	if (p.personalRecords) put(`DI-Connect-Fitness/${ADDRESS}_personalRecord.json`, [{ personalRecords: p.personalRecords }]);
	if (p.uploaded) files["DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip"] = makeZip(Object.fromEntries(Object.entries(p.uploaded).map(([name, bytes]) => [`${ADDRESS}_${name}`, bytes])));
	return makeZip({ ...files, ...p.extra });
}

// ---- Strava's archive ----------------------------------------------------------

/** The header of activities.csv as a Russian account gets it: 104 columns, several names twice. */
export const STRAVA_HEADER_RU =
	"ID физической активности,Дата тренировки,Название тренировки,Тип активности,Описание физической активности,Общее время,Расстояние,Макс. пульс,Относительное усилие,На работу,Личные заметки о тренировке,Снаряжение для физической активности,Название файла,Вес спортсмена,Вес велосипеда,Общее время,Время в движении,Дистанция,Макс. скорость,Средняя скорость,Набор высоты,Высота спуска,Высота низменности,Высота подъема,Макс. уклон,Средний угол уклона,Средний угол подъема,Средний угол спуска,Макс. каденс,Средний каденс,Макс. пульс,Средний пульс,Макс. мощность (Ватт),Средняя мощность (Ватт),Калории"
		.split(",")
		.concat(Array.from({ length: 69 }, (_, i) => `Колонка ${36 + i}`));

export interface StravaRow {
	id: number;
	/** As Strava writes it, in UTC: "24 апр. 2021 г., 08:25:00" (it puts a narrow no-break space before "г."). */
	date: string;
	name?: string;
	type?: string;
	description?: string;
	/** Path inside the archive, e.g. "activities/1.gpx". Empty for an activity without a file. */
	file?: string;
	elapsedSeconds?: number;
	movingSeconds?: number;
	distanceMeters?: number;
	avgHr?: number;
	maxHr?: number;
	elevationGain?: number;
	avgSpeed?: number;
	calories?: number;
	gear?: string;
}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function stravaCsv(rows: StravaRow[], header: string[] = STRAVA_HEADER_RU): string {
	const lines = [header.map(csvCell).join(",")];
	for (const r of rows) {
		const cells = Array.from({ length: header.length }, () => "");
		const set = (i: number, v: string | number | undefined) => {
			if (v !== undefined) cells[i] = String(v);
		};
		set(0, r.id);
		set(1, r.date);
		set(2, r.name ?? "Утренний заезд");
		set(3, r.type ?? "Велосипед");
	set(4, r.description);
		set(5, r.elapsedSeconds ?? 3600);
		// The short distance column is in kilometres with a decimal comma; the long one in metres.
		set(6, ((r.distanceMeters ?? 25_000) / 1000).toFixed(2).replace(".", ","));
		set(11, r.gear);
		set(12, r.file ?? "");
		set(15, (r.elapsedSeconds ?? 3600).toFixed(1));
		set(16, (r.movingSeconds ?? r.elapsedSeconds ?? 3600).toFixed(1));
		set(17, (r.distanceMeters ?? 25_000).toFixed(1));
		set(19, r.avgSpeed);
		set(20, r.elevationGain);
		set(30, r.maxHr);
		set(31, r.avgHr);
		set(34, r.calories);
		lines.push(cells.map(csvCell).join(","));
	}
	return `${lines.join("\n")}\n`;
}

/** A zip laid out like Strava's archive: the list, the activity files it names, and things that are not imported. */
export function makeStravaExport(rows: StravaRow[], files: Record<string, string | Uint8Array> = {}, o: { header?: string[]; extra?: Record<string, string | Uint8Array> } = {}): Buffer {
	return makeZip({
		"activities.csv": stravaCsv(rows, o.header),
		"bikes.csv": "Название велосипеда,Марка велосипеда\nGravel,Giant\n",
		"followers.csv": "Follower\nA person\n",
		"media/1.jpg": "not a picture",
		"profile.csv": `Email\n${ADDRESS}\n`,
		...files,
		...o.extra,
	});
}

export const gz = (content: string | Uint8Array) => gzipSync(content);

/** Strava's Russian date for a moment given as ISO text in UTC. */
export function stravaDateRu(isoUtc: string): string {
	const d = new Date(isoUtc);
	const months = ["янв.", "февр.", "мар.", "апр.", "мая", "июн.", "июл.", "авг.", "сент.", "окт.", "нояб.", "дек."];
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} г., ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}

// Draws the charts of the dashboard page (src/dashboard.ts puts this script into the page): plain
// SVG made from the numbers in the page's JSON. No library and nothing from the network.
"use strict";
(function () {
	const D = JSON.parse(document.getElementById("dashboard-data").textContent);
	const SVG = "http://www.w3.org/2000/svg";
	const DAY = 86400000;
	const css = getComputedStyle(document.documentElement);
	const cssVar = (name) => css.getPropertyValue(name).trim();

	const svg = (tag, attrs, parent) => {
		const e = document.createElementNS(SVG, tag);
		for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
		if (parent) parent.appendChild(e);
		return e;
	};
	const html = (tag, cls, text, parent) => {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text !== undefined) e.textContent = text;
		if (parent) parent.appendChild(e);
		return e;
	};

	// The page is a snapshot made on the Mac. Opened long after that (the Mac off or asleep, the
	// upload failing), it says so at the top: its "last night" and its plan are of that time.
	const ageH = (Date.now() - Date.parse(D.generatedAt)) / 3600000;
	if (ageH > 3) {
		const age = ageH < 48 ? `${Math.floor(ageH)} ч` : `${Math.floor(ageH / 24)} дн.`;
		html("div", "warning", `Страница собрана ${age} назад и с тех пор не обновлялась. Всё ниже, и «прошлая ночь», и план, относится к тому времени.`, document.querySelector("header"));
	}

	const dayNum = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / DAY;
	const dayOf = (n) => new Date(n * DAY).toISOString().slice(0, 10);
	const fmtDay = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
	const fmtMonth = new Intl.DateTimeFormat("ru-RU", { month: "short", timeZone: "UTC" });
	const fmtMonthYear = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });
	const fmtDayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "UTC" });
	const today = dayNum(D.today);
	const pad2 = (n) => String(n).padStart(2, "0");

	const FORMATS = {
		num: (v) => (Math.round(v * 10) / 10).toLocaleString("ru-RU"),
		int: (v) => Math.round(v).toLocaleString("ru-RU"),
		hours: (v) => {
			const m = Math.round(v * 60);
			return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч ${pad2(m % 60)} мин`;
		},
		minutes: (v) => `${Math.round(v).toLocaleString("ru-RU")} мин`,
		hoursShort: (v) => `${(Math.round(v * 10) / 10).toLocaleString("ru-RU")} ч`,
		race: (v) => {
			const s = Math.round(v);
			const h = Math.floor(s / 3600);
			const m = Math.floor((s % 3600) / 60);
			return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
		},
	};

	/** A step of 1, 2 or 5 times a power of ten that cuts `span` into about `count` parts. */
	function niceStep(span, count) {
		const raw = span / Math.max(1, count);
		if (!(raw > 0)) return 1;
		const p = Math.pow(10, Math.floor(Math.log10(raw)));
		const f = raw / p;
		return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
	}

	/** Labels for a time axis from day x0 to day x1: years over a long span, otherwise months. */
	function timeTicks(x0, x1, width) {
		const max = Math.max(2, Math.floor(width / 72));
		const months = [];
		const start = new Date(x0 * DAY);
		for (let d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); d.getTime() / DAY <= x1; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
			if (d.getTime() / DAY >= x0) months.push(d);
		}
		if (x1 - x0 > 800) {
			const years = months.filter((m) => m.getUTCMonth() === 0);
			const step = Math.max(1, Math.ceil(years.length / max));
			return years.filter((_, i) => i % step === 0).map((m) => ({ x: m.getTime() / DAY, label: String(m.getUTCFullYear()) }));
		}
		if (!months.length) return [x0, x1].map((x) => ({ x, label: fmtDayMonth.format(new Date(x * DAY)) }));
		const step = [1, 2, 3, 6, 12].find((s) => months.length / s <= max) || 12;
		const picked = months.filter((m) => m.getUTCMonth() % step === 0);
		return picked.map((m, i) => ({ x: m.getTime() / DAY, label: m.getUTCMonth() === 0 || i === 0 ? `${fmtMonth.format(m)} ${m.getUTCFullYear()}` : fmtMonth.format(m) }));
	}

	/** A day series ({from, values}) as points, or points ({days, values}) as they are. */
	function asPoints(s) {
		if (s.days) return s;
		const base = s.values.length ? dayNum(s.from) : 0;
		return { days: s.values.map((_, i) => dayOf(base + i)), values: s.values };
	}

	/** Runs of indexes inside [x0, x1] where `ok` holds, cut where two neighbours are more than `gap` days apart. */
	function runs(days, ok, x0, x1, gap) {
		const out = [];
		let cur = [];
		let last = null;
		for (let i = 0; i < days.length; i++) {
			const x = dayNum(days[i]);
			if (x < x0 || x > x1 || !ok(i)) continue;
			if (last !== null && x - last > gap) {
				out.push(cur);
				cur = [];
			}
			cur.push(i);
			last = x;
		}
		if (cur.length) out.push(cur);
		return out;
	}

	/** Where a time label stands: centred, or ending at the right edge when it would hang out. */
	const anchorAt = (x, label, right) => (x + label.length * 3.4 > right ? "end" : x - label.length * 3.4 < 0 ? "start" : "middle");

	function legend(mount, items) {
		if (items.length < 2) return;
		const box = html("div", "legend", undefined, mount);
		for (const it of items) {
			const s = html("span", "", it.label, box);
			s.style.setProperty("--sw", it.color);
		}
	}

	// A tip shown by a touch stays until the next touch elsewhere: a finger lifted is not a pointer gone.
	document.addEventListener("pointerdown", (ev) => {
		for (const tip of document.querySelectorAll(".tip")) if (!tip.parentElement.contains(ev.target)) tip.hidden = true;
	});
	const unlessTouch = (hide) => (ev) => {
		if (ev.pointerType !== "touch") hide();
	};

	function tooltip(mount) {
		const tip = html("div", "tip", undefined, mount);
		tip.hidden = true;
		return {
			show(px, width, title, rows) {
				tip.textContent = "";
				html("div", "tip-day", title, tip);
				for (const [label, value, color] of rows) {
					const r = html("div", "tip-row", undefined, tip);
					const sw = html("span", "sw", undefined, r);
					sw.style.background = color;
					html("span", "", value === "" ? label : `${label}: ${value}`, r);
				}
				tip.hidden = false;
				const box = mount.getBoundingClientRect();
				const left = (px / width) * box.width;
				const w = tip.offsetWidth;
				tip.style.left = `${Math.max(0, Math.min(box.width - w, left > box.width / 2 ? left - w - 12 : left + 12))}px`;
			},
			hide() {
				tip.hidden = true;
			},
		};
	}

	/**
	 * A time chart. o.series: [{label, data, color, kind: "line" | "dots", width, dash}],
	 * o.bands: [{label, low, high, color}], o.x0 and o.x1: the days shown, o.format: how values read.
	 */
	function lineChart(mount, o) {
		mount.textContent = "";
		const width = Math.max(280, Math.floor(mount.clientWidth));
		const height = o.height || 180;
		const m = { l: 48, r: 10, t: 8, b: 22 };
		const fmt = FORMATS[o.format || "num"];
		const tickFmt = FORMATS[o.tickFormat || o.format || "num"];
		const series = o.series.map((s) => ({ ...s, p: asPoints(s.data) }));
		const bands = (o.bands || []).map((b) => ({ ...b, lo: asPoints(b.low), hi: asPoints(b.high) }));
		let x0 = o.x0;
		const x1 = o.x1;
		// Start where the first value in the period is, so a short history fills the width.
		let firstX = Infinity;
		let lo = Infinity;
		let hi = -Infinity;
		const see = (days, values) => {
			for (let i = 0; i < days.length; i++) {
				const v = values[i];
				const x = dayNum(days[i]);
				if (v === null || v === undefined || x < x0 || x > x1) continue;
				firstX = Math.min(firstX, x);
				lo = Math.min(lo, v);
				hi = Math.max(hi, v);
			}
		};
		for (const s of series) see(s.p.days, s.p.values);
		for (const b of bands) {
			see(b.lo.days, b.lo.values);
			see(b.hi.days, b.hi.values);
		}
		if (!Number.isFinite(lo)) {
			const any = series.some((s) => s.p.values.some((v) => v !== null && v !== undefined)) || bands.some((b) => b.hi.values.some((v) => v !== null && v !== undefined));
			html("p", "empty", any ? "За этот период данных нет." : o.empty || "За этот период данных нет.", mount);
			return;
		}
		x0 = Math.max(x0, firstX);
		if (x1 - x0 < 7) x0 = x1 - 7;
		if (o.yMin !== undefined) lo = Math.min(lo, o.yMin);
		if (lo === hi) {
			lo -= 1;
			hi += 1;
		}
		const room = (hi - lo) * 0.08;
		lo -= room;
		hi += room;
		if (o.floor !== undefined) lo = Math.max(lo, Math.min(o.floor, lo + room));
		let step = o.format === "race" && hi - lo > 240 ? niceStep((hi - lo) / 60, 4) * 60 : niceStep(hi - lo, 4);
		if (o.format === "race" || (o.tickFormat || o.format) === "int") step = Math.max(1, step);
		const X = (x) => m.l + ((x - x0) / (x1 - x0)) * (width - m.l - m.r);
		const Y = (v) => m.t + (1 - (v - lo) / (hi - lo)) * (height - m.t - m.b);
		const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "chart", role: "img", "aria-label": o.title || "" }, mount);
		const first = Math.ceil(lo / step);
		for (let k = 0; k < 40; k++) {
			const v = (first + k) * step || 0;
			if (v > hi || (k && v === (first + k - 1) * step)) break;
			svg("line", { x1: m.l, x2: width - m.r, y1: Y(v).toFixed(1), y2: Y(v).toFixed(1), class: "grid" }, root);
			svg("text", { x: m.l - 6, y: (Y(v) + 4).toFixed(1), class: "tick", "text-anchor": "end" }, root).textContent = tickFmt(v);
		}
		for (const t of timeTicks(x0, x1, width - m.l - m.r)) {
			svg("line", { x1: X(t.x).toFixed(1), x2: X(t.x).toFixed(1), y1: height - m.b, y2: height - m.b + 4, class: "axis" }, root);
			svg("text", { x: X(t.x).toFixed(1), y: height - 5, class: "tick", "text-anchor": anchorAt(X(t.x), t.label, width) }, root).textContent = t.label;
		}
		const gap = o.gap || 3;
		for (const b of bands) {
			const low = new Map(b.lo.days.map((d, i) => [d, b.lo.values[i]]));
			const days = b.hi.days;
			for (const run of runs(days, (i) => b.hi.values[i] !== null && low.get(days[i]) !== null && low.get(days[i]) !== undefined, x0, x1, gap)) {
				const top = run.map((i) => `${X(dayNum(days[i])).toFixed(1)},${Y(b.hi.values[i]).toFixed(1)}`);
				const bottom = run
					.slice()
					.reverse()
					.map((i) => `${X(dayNum(days[i])).toFixed(1)},${Y(low.get(days[i])).toFixed(1)}`);
				svg("polygon", { points: top.concat(bottom).join(" "), fill: b.color, stroke: "none" }, root);
			}
		}
		for (const s of series) {
			const { days, values } = s.p;
			if (s.kind === "dots") {
				for (let i = 0; i < days.length; i++) {
					const x = dayNum(days[i]);
					if (values[i] === null || x < x0 || x > x1) continue;
					svg("circle", { cx: X(x).toFixed(1), cy: Y(values[i]).toFixed(1), r: s.r || 2, fill: s.color }, root);
				}
				continue;
			}
			for (const run of runs(days, (i) => values[i] !== null, x0, x1, gap)) {
				if (run.length === 1) {
					svg("circle", { cx: X(dayNum(days[run[0]])).toFixed(1), cy: Y(values[run[0]]).toFixed(1), r: 2.5, fill: s.color }, root);
					continue;
				}
				const d = run.map((i, k) => `${k ? "L" : "M"}${X(dayNum(days[i])).toFixed(1)},${Y(values[i]).toFixed(1)}`).join("");
				svg("path", { d, class: "line", stroke: s.color, "stroke-width": s.width || 2, "stroke-dasharray": s.dash || "none" }, root);
			}
		}
		// Hover or touch: the values of the day under the pointer.
		const lookup = series.map((s) => new Map(s.p.days.map((d, i) => [d, s.p.values[i]])));
		const bandLookup = bands.map((b) => ({ lo: new Map(b.lo.days.map((d, i) => [d, b.lo.values[i]])), hi: new Map(b.hi.days.map((d, i) => [d, b.hi.values[i]])) }));
		const withValue = new Set();
		const note = (days, values) => days.forEach((d, i) => {
			const x = dayNum(d);
			if (values[i] !== null && values[i] !== undefined && x >= x0 && x <= x1) withValue.add(x);
		});
		for (const s of series) note(s.p.days, s.p.values);
		for (const b of bands) note(b.hi.days, b.hi.values);
		const valueDays = [...withValue].sort((a, b) => a - b);
		const reach = Math.max(gap, (8 * (x1 - x0)) / (width - m.l - m.r));
		const nearest = (x) => {
			let a = 0;
			let b = valueDays.length - 1;
			while (a < b) {
				const c = (a + b) >> 1;
				if (valueDays[c] < x) a = c + 1;
				else b = c;
			}
			const best = [valueDays[a - 1], valueDays[a]].filter((v) => v !== undefined).sort((p, q) => Math.abs(p - x) - Math.abs(q - x))[0];
			return best !== undefined && Math.abs(best - x) <= reach ? best : null;
		};
		const marker = svg("line", { y1: m.t, y2: height - m.b, class: "marker", visibility: "hidden" }, root);
		const tip = tooltip(mount);
		const overlay = svg("rect", { x: m.l, y: m.t, width: width - m.l, height: height - m.t - m.b, fill: "transparent" }, root);
		const move = (ev) => {
			const box = root.getBoundingClientRect();
			const px = ((ev.clientX - box.left) / box.width) * width;
			const near = nearest(x0 + ((px - m.l) / (width - m.l - m.r)) * (x1 - x0));
			if (near === null) {
				tip.hide();
				marker.setAttribute("visibility", "hidden");
				return;
			}
			const day = dayOf(near);
			const rows = [];
			series.forEach((s, k) => {
				const v = lookup[k].get(day);
				if (v !== null && v !== undefined) rows.push([s.label, fmt(v), s.color]);
			});
			bands.forEach((b, k) => {
				const l = bandLookup[k].lo.get(day);
				const h = bandLookup[k].hi.get(day);
				if (l !== null && l !== undefined && h !== null && h !== undefined) rows.push([b.label, `${fmt(l)}–${fmt(h)}`, b.color]);
			});
			if (!rows.length) {
				tip.hide();
				marker.setAttribute("visibility", "hidden");
				return;
			}
			const mx = X(dayNum(day)).toFixed(1);
			marker.setAttribute("x1", mx);
			marker.setAttribute("x2", mx);
			marker.setAttribute("visibility", "visible");
			tip.show(Number(mx), width, fmtDay.format(new Date(dayNum(day) * DAY)), rows);
		};
		overlay.addEventListener("pointermove", move);
		overlay.addEventListener("pointerdown", move);
		overlay.addEventListener(
			"pointerleave",
			unlessTouch(() => {
				tip.hide();
				marker.setAttribute("visibility", "hidden");
			}),
		);
		legend(mount, [...series.filter((s) => s.label).map((s) => ({ label: s.label, color: s.color })), ...bands.map((b) => ({ label: b.label, color: b.color }))]);
	}

	/** Bars by month, stacked. o.months: ["YYYY-MM"], o.stacks: [{label, values, color}], o.from: first month shown. */
	function barChart(mount, o) {
		mount.textContent = "";
		const width = Math.max(280, Math.floor(mount.clientWidth));
		const height = o.height || 200;
		const m = { l: 48, r: 10, t: 8, b: 22 };
		const fmt = FORMATS[o.format || "num"];
		const first = Math.max(0, o.months.indexOf(o.from));
		const months = o.months.slice(first);
		const stacks = o.stacks.map((s) => ({ ...s, values: s.values.slice(first) })).filter((s) => s.values.some((v) => v > 0));
		if (!months.length || !stacks.length) {
			html("p", "empty", o.empty || "За этот период данных нет.", mount);
			return;
		}
		const totals = months.map((_, i) => stacks.reduce((a, s) => a + s.values[i], 0));
		let hi = Math.max(...totals);
		if (!(hi > 0)) hi = 1;
		const step = niceStep(hi, 4);
		hi = Math.ceil((hi * 1.05) / step) * step;
		const bw = (width - m.l - m.r) / months.length;
		const Y = (v) => m.t + (1 - v / hi) * (height - m.t - m.b);
		const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "chart", role: "img", "aria-label": o.title || "" }, mount);
		for (let v = 0; v <= hi + 1e-9; v += step) {
			svg("line", { x1: m.l, x2: width - m.r, y1: Y(v).toFixed(1), y2: Y(v).toFixed(1), class: "grid" }, root);
			svg("text", { x: m.l - 6, y: (Y(v) + 4).toFixed(1), class: "tick", "text-anchor": "end" }, root).textContent = fmt(v);
		}
		// Year labels at each January, or month labels for a short span.
		const short = months.length <= 18;
		const every = short ? Math.max(1, Math.ceil(months.length / Math.max(2, Math.floor((width - m.l - m.r) / 60)))) : 1;
		months.forEach((mo, i) => {
			const d = new Date(`${mo}-01T00:00:00Z`);
			const label = short ? (i % every === 0 ? fmtMonth.format(d) : "") : mo.endsWith("-01") ? mo.slice(0, 4) : "";
			if (!label) return;
			const x = m.l + i * bw + (short ? bw / 2 : 0);
			svg("text", { x: x.toFixed(1), y: height - 5, class: "tick", "text-anchor": short ? "middle" : "start" }, root).textContent = label;
		});
		const gapPx = bw > 6 ? Math.min(3, bw * 0.2) : 0;
		months.forEach((_, i) => {
			let y = 0;
			for (const s of stacks) {
				const v = s.values[i];
				if (!(v > 0)) continue;
				svg("rect", { x: (m.l + i * bw + gapPx / 2).toFixed(1), y: Y(y + v).toFixed(1), width: Math.max(0.5, bw - gapPx).toFixed(1), height: Math.max(0.5, Y(y) - Y(y + v)).toFixed(1), fill: s.color }, root);
				y += v;
			}
		});
		const tip = tooltip(mount);
		const overlay = svg("rect", { x: m.l, y: m.t, width: width - m.l - m.r, height: height - m.t - m.b, fill: "transparent" }, root);
		const move = (ev) => {
			const box = root.getBoundingClientRect();
			const px = ((ev.clientX - box.left) / box.width) * width;
			const i = Math.floor((px - m.l) / bw);
			if (i < 0 || i >= months.length) return tip.hide();
			const rows = stacks.filter((s) => s.values[i] > 0).map((s) => [s.label, fmt(s.values[i]), s.color]);
			if (stacks.length > 1) rows.push(["всего", fmt(totals[i]), "transparent"]);
			tip.show(m.l + (i + 0.5) * bw, width, fmtMonthYear.format(new Date(`${months[i]}-01T00:00:00Z`)), rows);
		};
		overlay.addEventListener("pointermove", move);
		overlay.addEventListener("pointerdown", move);
		overlay.addEventListener("pointerleave", unlessTouch(() => tip.hide()));
		legend(mount, stacks.map((s) => ({ label: s.label, color: s.color })));
	}

	// Without Object.prototype, so a status named "constructor" finds no colour and no label.
	const table = (o) => Object.assign(Object.create(null), o);
	const STATUS_COLORS = table({
		PEAKING: "#8e44ad",
		PRODUCTIVE: "#2e9d4f",
		MAINTAINING: "#c9a227",
		RECOVERY: "#3a8dde",
		UNPRODUCTIVE: "#e67e22",
		DETRAINING: "#95a5a6",
		OVERREACHING: "#e74c3c",
		STRAINED: "#b03a2e",
		NO_STATUS: "transparent",
	});
	const STATUS_LABELS = table({
		PEAKING: "пик формы",
		PRODUCTIVE: "продуктивно",
		MAINTAINING: "поддержание",
		RECOVERY: "восстановление",
		UNPRODUCTIVE: "непродуктивно",
		DETRAINING: "потеря формы",
		OVERREACHING: "перегрузка",
		STRAINED: "напряжение",
		NO_STATUS: "нет статуса",
	});

	/** One coloured stripe per day for Garmin's training status. */
	function statusStrip(mount, o) {
		mount.textContent = "";
		const width = Math.max(280, Math.floor(mount.clientWidth));
		const height = 46;
		const m = { l: 48, r: 10, t: 4, b: 18 };
		const idx = [];
		for (let i = 0; i < o.days.length; i++) {
			const x = dayNum(o.days[i]);
			if (x >= o.x0 && x <= o.x1) idx.push(i);
		}
		if (!idx.length) {
			html("p", "empty", "За этот период статуса нет.", mount);
			return;
		}
		const x1 = o.x1;
		const x0 = Math.min(Math.max(o.x0, dayNum(o.days[idx[0]])), x1 - 7);
		const X = (x) => m.l + ((x - x0) / (x1 - x0 + 1)) * (width - m.l - m.r);
		const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "chart", role: "img", "aria-label": "Статус тренированности по дням" }, mount);
		svg("rect", { x: m.l, y: m.t, width: width - m.l - m.r, height: height - m.t - m.b, fill: cssVar("--grid") }, root);
		const byDay = new Map();
		for (const i of idx) {
			const v = o.values[i];
			byDay.set(o.days[i], v);
			const color = STATUS_COLORS[v];
			if (!color || color === "transparent") continue;
			const x = dayNum(o.days[i]);
			svg("rect", { x: X(x).toFixed(2), y: m.t, width: Math.max(1, X(x + 1) - X(x)).toFixed(2), height: height - m.t - m.b, fill: color }, root);
		}
		for (const t of timeTicks(x0, x1, width - m.l - m.r)) svg("text", { x: X(t.x).toFixed(1), y: height - 4, class: "tick", "text-anchor": anchorAt(X(t.x), t.label, width) }, root).textContent = t.label;
		const tip = tooltip(mount);
		const overlay = svg("rect", { x: m.l, y: m.t, width: width - m.l - m.r, height: height - m.t - m.b, fill: "transparent" }, root);
		const move = (ev) => {
			const box = root.getBoundingClientRect();
			const px = ((ev.clientX - box.left) / box.width) * width;
			const day = dayOf(Math.floor(x0 + ((px - m.l) / (width - m.l - m.r)) * (x1 - x0 + 1)));
			const v = byDay.get(day);
			if (v === undefined) return tip.hide();
			tip.show(px, width, fmtDay.format(new Date(dayNum(day) * DAY)), [[STATUS_LABELS[v] || v.toLowerCase(), "", STATUS_COLORS[v] || "transparent"]]);
		};
		overlay.addEventListener("pointermove", move);
		overlay.addEventListener("pointerdown", move);
		overlay.addEventListener("pointerleave", unlessTouch(() => tip.hide()));
		const present = new Set(idx.map((i) => o.values[i]));
		legend(
			mount,
			Object.keys(STATUS_COLORS)
				.filter((k) => present.has(k) && k !== "NO_STATUS")
				.map((k) => ({ label: STATUS_LABELS[k], color: STATUS_COLORS[k] })),
		);
	}

	// ---- sleep by day, from 18:00 to 18:00

	/** "YYYY-MM-DD HH:MM" on the watch's clock as minutes since 1970, read as UTC. */
	const wallMin = (t) => Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 1, +t.slice(8, 10), +t.slice(11, 13), +t.slice(14, 16)) / 60000;
	/** The day a minute belongs to: day n runs from 18:00 of day n - 1 to 18:00 of day n. */
	const dayOfMin = (t) => Math.floor((t + 360) / 1440);
	/** Minutes from 18:00 the day before as the time of day. */
	const clock = (v) => {
		const t = (((1080 + Math.round(v)) % 1440) + 1440) % 1440;
		return `${pad2(Math.floor(t / 60))}:${pad2(t % 60)}`;
	};
	/** "HH:MM" as minutes from 18:00 the day before. */
	const goalMin = (time) => (((+time.slice(0, 2) * 60 + +time.slice(3, 5) - 1080) % 1440) + 1440) % 1440;

	/**
	 * One column per day, 18:00 at the top and 18:00 again at the bottom; each stretch of sleep is a
	 * bar from falling asleep to waking up, daytime naps lighter. The goal is a line across the days it holds.
	 */
	function sleepChart(mount, o) {
		mount.textContent = "";
		const width = Math.max(280, Math.floor(mount.clientWidth));
		const height = 300;
		const m = { l: 48, r: 10, t: 8, b: 22 };
		const eps = o.episodes.map((e) => ({ s: wallMin(e.start), e: wallMin(e.end), nap: e.nap, text: `${e.start.slice(11, 16)}–${e.end.slice(11, 16)}` }));
		const x1 = o.x1;
		let x0 = o.x0;
		let firstX = Infinity;
		for (const e of eps) {
			const a = dayOfMin(e.s);
			const b = dayOfMin(e.e - 1);
			if (b >= x0 && a <= x1) firstX = Math.min(firstX, Math.max(a, x0));
		}
		if (!Number.isFinite(firstX)) {
			html("p", "empty", "За этот период сна в архиве нет.", mount);
			return;
		}
		x0 = Math.min(firstX, x1 - 7);
		const cols = x1 - x0 + 1;
		const plotW = width - m.l - m.r;
		const X = (x) => m.l + ((x - x0) / cols) * plotW;
		const Y = (v) => m.t + (v / 1440) * (height - m.t - m.b);
		const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "chart", role: "img", "aria-label": "Сон по суткам с 18:00 до 18:00" }, mount);
		for (let v = 0; v <= 1440; v += 180) {
			svg("line", { x1: m.l, x2: width - m.r, y1: Y(v).toFixed(1), y2: Y(v).toFixed(1), class: "grid" }, root);
			svg("text", { x: m.l - 6, y: (Y(v) + 4).toFixed(1), class: "tick", "text-anchor": "end" }, root).textContent = clock(v);
		}
		const colW = plotW / cols;
		const gap = colW > 4 ? Math.min(1.5, colW * 0.15) : 0;
		const night = cssVar("--c-main");
		const nap = cssVar("--c-dots");
		for (const e of eps) {
			for (let d = Math.max(dayOfMin(e.s), x0); d <= Math.min(dayOfMin(e.e - 1), x1); d++) {
				const ws = d * 1440 - 360;
				const a = Math.max(e.s, ws) - ws;
				const b = Math.min(e.e, ws + 1440) - ws;
				svg("rect", { x: (X(d) + gap).toFixed(2), y: Y(a).toFixed(1), width: Math.max(0.6, colW - 2 * gap).toFixed(2), height: Math.max(0.8, Y(b) - Y(a)).toFixed(1), fill: e.nap ? nap : night }, root);
			}
		}
		const goals = o.goals;
		const goalColor = cssVar("--c-second");
		let goalDrawn = false;
		goals.forEach((g, i) => {
			const a = Math.max(dayNum(g.from), x0);
			const b = Math.min(i + 1 < goals.length ? dayNum(goals[i + 1].from) - 1 : x1, x1);
			if (a > b) return;
			goalDrawn = true;
			const y = Y(goalMin(g.time)).toFixed(1);
			svg("line", { x1: X(a).toFixed(1), x2: X(b + 1).toFixed(1), y1: y, y2: y, stroke: goalColor, "stroke-width": 2 }, root);
		});
		for (const t of timeTicks(x0, x1, plotW)) {
			svg("line", { x1: X(t.x).toFixed(1), x2: X(t.x).toFixed(1), y1: height - m.b, y2: height - m.b + 4, class: "axis" }, root);
			svg("text", { x: X(t.x).toFixed(1), y: height - 5, class: "tick", "text-anchor": anchorAt(X(t.x), t.label, width) }, root).textContent = t.label;
		}
		// Hover or touch: the day's stretches of sleep and its wake-up.
		const info = new Map(o.days.map((d) => [d.day, d]));
		const marker = svg("rect", { y: m.t, height: height - m.t - m.b, fill: cssVar("--grid"), opacity: 0.6, visibility: "hidden" }, root);
		root.insertBefore(marker, root.firstChild);
		const tip = tooltip(mount);
		const overlay = svg("rect", { x: m.l, y: m.t, width: plotW, height: height - m.t - m.b, fill: "transparent" }, root);
		const move = (ev) => {
			const box = root.getBoundingClientRect();
			const px = ((ev.clientX - box.left) / box.width) * width;
			const d = Math.floor(x0 + ((px - m.l) / plotW) * cols);
			const ws = d * 1440 - 360;
			const rows = eps.filter((e) => e.e > ws && e.s < ws + 1440).map((e) => [e.nap ? "дневной сон" : "ночь", e.text, e.nap ? nap : night]);
			const day = info.get(dayOf(d));
			if (day && day.wake !== null) rows.push([`подъём ${clock(day.wake)}${day.counted === true ? ", засчитан" : day.counted === false ? ", не засчитан" : ""}`, "", "transparent"]);
			else if (day && day.counted === false) rows.push(["ночного сна до цели нет, не засчитан", "", "transparent"]);
			if (!rows.length) {
				tip.hide();
				marker.setAttribute("visibility", "hidden");
				return;
			}
			marker.setAttribute("x", X(d).toFixed(2));
			marker.setAttribute("width", colW.toFixed(2));
			marker.setAttribute("visibility", "visible");
			tip.show(X(d) + colW / 2, width, fmtDay.format(new Date(d * DAY)), rows);
		};
		overlay.addEventListener("pointermove", move);
		overlay.addEventListener("pointerdown", move);
		overlay.addEventListener(
			"pointerleave",
			unlessTouch(() => {
				tip.hide();
				marker.setAttribute("visibility", "hidden");
			}),
		);
		const items = [{ label: "ночной сон", color: night }];
		if (eps.some((e) => e.nap)) items.push({ label: "дневной сон", color: nap });
		if (goalDrawn) items.push({ label: "цель подъёма", color: goalColor });
		legend(mount, items);
	}

	// ---- the blocks and their periods

	const SPORT_LABELS = { running: "бег", cycling: "велосипед", walking_hiking: "ходьба и походы", swimming: "плавание", gym: "зал", mind_body: "йога и растяжка", other: "другое" };
	const SPORT_COLORS = { running: "--c-run", cycling: "--c-ride", walking_hiking: "--c-walk", swimming: "--c-swim", gym: "--c-gym", mind_body: "--c-mind", other: "--c-other" };
	const range = { sleep: "90", garmin: "all", recovery: "365", volume: "all" };
	const startOf = (r) => (r === "all" ? -Infinity : today - Number(r) + 1);
	const byId = (id) => document.getElementById(id);

	function drawSleep() {
		const mount = byId("sleep-chart");
		const r = D.sleepRegime;
		if (!mount || !r) return;
		const x0 = startOf(range.sleep);
		sleepChart(mount, { episodes: r.episodes, days: r.days, goals: r.goals, x0: Number.isFinite(x0) ? x0 : -1e9, x1: today });
		// The weeks of the table follow the period too: a week shows while its Sunday is in it.
		for (const row of document.querySelectorAll('section[data-block="sleep"] tr[data-end]')) row.hidden = Number.isFinite(x0) && dayNum(row.getAttribute("data-end")) < x0;
	}

	function drawGarmin() {
		const x0 = startOf(range.garmin);
		const g = D.garmin;
		statusStrip(byId("garmin-status"), { days: g.status.days, values: g.status.values, x0: Number.isFinite(x0) ? x0 : -1e9, x1: today });
		const from = Number.isFinite(x0) ? x0 : -1e9;
		lineChart(byId("garmin-vo2"), { title: "VO2 max", x0: from, x1: today, gap: 45, series: [{ label: "VO2 max", data: g.vo2max, color: cssVar("--c-main") }], empty: "VO2 max в архиве нет." });
		lineChart(byId("garmin-age"), {
			title: "Фитнес-возраст",
			x0: from,
			x1: today,
			gap: 45,
			series: [
				{ label: "фитнес-возраст", data: g.fitnessAge, color: cssVar("--c-main") },
				{ label: "возраст", data: g.age, color: cssVar("--c-other"), dash: "4 4", width: 1.5 },
			],
			empty: "Фитнес-возраст приходит с экспортом аккаунта.",
		});
		lineChart(byId("garmin-race5"), { title: "Прогноз на 5 км", x0: from, x1: today, gap: 45, format: "race", series: [{ label: "5 км", data: g.race5k, color: cssVar("--c-second") }], empty: "Прогнозы приходят с экспортом аккаунта." });
		lineChart(byId("garmin-race10"), { title: "Прогноз на 10 км", x0: from, x1: today, gap: 45, format: "race", series: [{ label: "10 км", data: g.race10k, color: cssVar("--c-second") }], empty: "Прогнозы приходят с экспортом аккаунта." });
	}

	function drawRecovery() {
		const r = D.recovery;
		const x0 = Number.isFinite(startOf(range.recovery)) ? startOf(range.recovery) : -1e9;
		lineChart(byId("rec-hrv"), {
			title: "HRV за ночь",
			x0,
			x1: today,
			series: [
				{ label: "за ночь", data: r.hrvNightly, color: cssVar("--c-dots"), kind: "dots" },
				{ label: "среднее за 7 дней", data: r.hrvWeekly, color: cssVar("--c-main") },
			],
			bands: [{ label: "норма Garmin", low: r.hrvLow, high: r.hrvHigh, color: cssVar("--c-band") }],
			empty: "HRV за этот период нет.",
		});
		lineChart(byId("rec-rhr"), {
			title: "Пульс покоя",
			x0,
			x1: today,
			format: "num",
			tickFormat: "int",
			series: [
				{ label: "за день", data: r.restingHr, color: cssVar("--c-dots"), kind: "dots" },
				{ label: "среднее за 7 дней", data: r.restingAvg7, color: cssVar("--c-main") },
			],
			bands: [{ label: "обычно", low: r.restingLow, high: r.restingHigh, color: cssVar("--c-band") }],
		});
		lineChart(byId("rec-sleep"), {
			title: "Сон",
			x0,
			x1: today,
			format: "hours",
			tickFormat: "hoursShort",
			floor: 0,
			series: [
				{ label: "за ночь", data: r.sleep, color: cssVar("--c-dots"), kind: "dots" },
				{ label: "среднее за 7 дней", data: r.sleepAvg7, color: cssVar("--c-main") },
			],
			bands: [{ label: "обычно", low: r.sleepLow, high: r.sleepHigh, color: cssVar("--c-band") }],
		});
	}

	function drawVolume() {
		const v = D.volume;
		const r = range.volume;
		const n = r === "all" ? v.months.length : r === "365" ? 12 : 3;
		const from = v.months[Math.max(0, v.months.length - n)];
		barChart(byId("vol-hours"), {
			title: "Часы в месяц по видам спорта",
			months: v.months,
			from,
			format: "hoursShort",
			stacks: v.sports.map((s) => ({ label: SPORT_LABELS[s] || s, values: v.hours[s], color: cssVar(SPORT_COLORS[s] || "--c-other") })),
			empty: "Тренировок за этот период нет.",
		});
		barChart(byId("vol-breath"), { title: "Дыхательные практики и медитации, сессий в месяц", months: v.months, from, height: 90, format: "int", stacks: [{ label: "сессий", values: v.breathing, color: cssVar("--c-breath") }], empty: "Дыхательных сессий за этот период нет." });
	}

	const KIND_LABELS = { session: "сессия", night: "ночь", imported: "импорт", meditation: "медитация", nap: "дневной сон" };
	const KIND_COLORS = { session: "--c-main", night: "--c-breath", imported: "--c-gym", meditation: "--c-mind", nap: "--c-swim" };

	function drawEeg() {
		const e = D.eeg;
		const mount = byId("eeg-minutes");
		if (!mount || !e || !e.months.length) return;
		// Every night recorded is some 12,000 minutes a month: past ten hours in a month the axis reads hours.
		const most = Math.max(0, ...e.months.map((_, i) => Object.keys(e.minutes).reduce((a, k) => a + (e.minutes[k][i] || 0), 0)));
		const inHours = most > 600;
		barChart(mount, {
			title: "Минуты записи Muse в месяц",
			months: e.months,
			from: e.months[0],
			format: inHours ? "hoursShort" : "minutes",
			stacks: Object.keys(e.minutes).map((k) => ({ label: Object.hasOwn(KIND_LABELS, k) ? KIND_LABELS[k] : k, values: inHours ? e.minutes[k].map((v) => v / 60) : e.minutes[k], color: cssVar(Object.hasOwn(KIND_COLORS, k) ? KIND_COLORS[k] : "--c-other") })),
			empty: "Записей нет.",
		});
	}

	const draw = { sleep: drawSleep, garmin: drawGarmin, recovery: drawRecovery, volume: drawVolume, eeg: drawEeg };

	for (const section of document.querySelectorAll("section[data-block]")) {
		const block = section.getAttribute("data-block");
		if (!draw[block]) continue;
		for (const button of section.querySelectorAll(".ranges button")) {
			button.addEventListener("click", () => {
				range[block] = button.getAttribute("data-range");
				for (const b of section.querySelectorAll(".ranges button")) b.setAttribute("aria-pressed", String(b === button));
				draw[block]();
			});
		}
	}
	const drawAll = () => {
		for (const k of Object.keys(draw)) draw[k]();
	};
	window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawAll);
	let pending = 0;
	window.addEventListener("resize", () => {
		clearTimeout(pending);
		pending = setTimeout(drawAll, 150);
	});
	drawAll();
})();

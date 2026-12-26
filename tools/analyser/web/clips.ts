// The level above the streams: all clips of a comparison, summed up and one by one, as HTML.
import {
  anchorOf, Clip, clipBdRate, clipGain, clipTimeChange, differing, Encode, gainAt, groupChange, groupShare, isCut, isMatched, kbps, mean, Point, rateLabel, Results, sizeChange, sizeClass, spread, ssimDb,
} from "../src/clips.ts";
import { diffOptions } from "../src/diff.ts";
import { GROUPS } from "../src/summary.ts";
import { esc, GROUP_LABELS, num, signed } from "./format.ts";
import { graph, hasGraph } from "./graph.ts";

/** What the reader chose. */
export interface ClipsView {
  rate: number;
  /** Size class, or "" for all. */
  size: string;
  sort: string;
  down: boolean;
  /** Clips whose other rates are shown. */
  open: Set<string>;
}

interface Column {
  key: string;
  head: string;
  about: string;
  value: (c: Clip, p: Point) => number;
  show: (v: number) => string;
  /** Whether it is there for each rate, or for all of them together. */
  each: boolean;
  /** Draw a bar beside the number, blue for less and red for more. */
  bar?: boolean;
}

const db = (v: number) => signed(v, 3), percent = (d: number) => (v: number) => Number.isNaN(v) ? "–" : `${signed(v, d)}%`;
const share = (d: number) => (v: number) => Number.isNaN(v) ? "–" : `${num(v, d)}%`;
const blocksOf = (e: Encode) => e.intra + e.inter + e.skip;
const speed = (c: Clip, e: Encode) => c.frames / e.seconds;
/** Bits per luma sample, which unlike kb/s compares between sizes and frame rates. */
const density = (c: Clip, e: Encode) => kbps(c, e) * 1000 / c.fps / (c.width * c.height);

const ONE: Column[] = [
  { key: "kbps", head: "kb/s", about: "Bitrate, without the settings x264 writes into the stream", value: (c, p) => kbps(c, p.a), show: (v) => num(v, v < 1000 ? 1 : 0), each: true },
  { key: "density", head: "Bits/pixel", about: "Bits per luma sample", value: (c, p) => density(c, p.a), show: (v) => num(v, 4), each: true },
  { key: "psnr", head: "PSNR", about: "Mean luma PSNR in dB", value: (_, p) => p.a.psnr[0], show: (v) => num(v, 2), each: true },
  { key: "ssim", head: "SSIM", about: "Mean luma SSIM in dB, −10·log10(1 − SSIM)", value: (_, p) => ssimDb(p.a.ssim), show: (v) => num(v, 2), each: true },
  { key: "qp", head: "Mean QP", about: "Mean of the frames' mean QPs", value: (_, p) => p.a.qp, show: (v) => num(v, 1), each: true },
  { key: "skip", head: "Skipped", about: "Blocks skipped", value: (_, p) => p.a.skip / blocksOf(p.a) * 100, show: share(0), each: true },
  { key: "speed", head: "Frames/s", about: "Speed of the encoder, tracing included", value: (c, p) => speed(c, p.a), show: (v) => num(v, v < 100 ? 1 : 0), each: true },
];
const TWO: Column[] = [
  { key: "bd", head: "BD-rate, PSNR", about: "Bits B needs for the same luma PSNR, over all rates", value: (c) => clipBdRate(c, "psnr"), show: percent(2), each: false, bar: true },
  { key: "bds", head: "BD-rate, SSIM", about: "Bits B needs for the same luma SSIM, over all rates", value: (c) => clipBdRate(c, "ssim"), show: percent(2), each: false },
  { key: "gain", head: "PSNR gain, dB", about: "How much higher B's luma PSNR is at the same bitrate, around this rate setting", value: (c, p) => gainAt(c, p, "psnr"), show: db, each: true },
  { ...ONE[0], head: "A, kb/s" },
  { key: "size", head: "Size", about: "Change in size at this rate setting", value: (_, p) => sizeChange(p), show: percent(2), each: true },
  { key: "dpsnr", head: "PSNR, dB", about: "Change in luma PSNR at this rate setting", value: (_, p) => p.b ? p.b.psnr[0] - p.a.psnr[0] : NaN, show: db, each: true },
  { key: "dssim", head: "SSIM, dB", about: "Change in luma SSIM at this rate setting, in dB", value: (_, p) => p.b ? ssimDb(p.b.ssim) - ssimDb(p.a.ssim) : NaN, show: db, each: true },
  { key: "differ", head: "Blocks differ", about: "Blocks decided differently at this rate setting, vectors merely inherited from changed neighbours left out", value: (_, p) => differing(p), show: share(0), each: true },
  { key: "time", head: "Time", about: "Change in encoding time over all rates, tracing included. Clips are encoded side by side, so take it as rough.", value: clipTimeChange, show: percent(0), each: false },
];
const two = (r: Results) => r.configs.length > 1;
const timed = (r: Results) => r.clips.some((c) => c.points.some((p) => p.a.seconds));
const columnsOf = (r: Results) => two(r) ? TWO.filter((c) => c.key !== "time" || timed(r)) : ONE;

export const firstView = (r: Results): ClipsView => ({
  // The middle of the range says the most about ordinary use.
  rate: r.rates[(r.rates.length - 1) >> 1], size: "", sort: two(r) ? "bd" : "name", down: false, open: new Set(),
});

/** A bar from a zero line in the middle, `full` reaching the end. */
function bar(v: number, full: number, title = ""): string {
  if (Number.isNaN(v)) return "";
  const w = full ? Math.min(1, Math.abs(v) / full) * 50 : 0;
  return `<span class="dbar"${title ? ` title="${esc(title)}"` : ""}><i class="${v < 0 ? "less" : "up"}" style="width:${w.toFixed(2)}%"></i></span>`;
}
const stack = (e: Encode, name: string) =>
  `<span class="mbbar">${groupShare(e).map((s, i) => s > 0 ? `<i class="g${i}" style="flex:${(s / 100).toFixed(5)}" title="${name}${GROUP_LABELS[GROUPS[i]]}: ${s.toFixed(1)}%"></i>` : "").join("")}</span>`;
const tile = (label: string, value: string, sub: string, about = "") =>
  `<div class="tile"${about ? ` title="${esc(about)}"` : ""}><h3>${label}</h3><strong>${value}</strong><p>${sub}</p></div>`;
const plural = (n: number, s: string) => `${n} ${s}${n === 1 ? "" : "s"}`;

/** Why there is no figure over all rates. */
const FEW = "Needs encodes of a clip at two rates or more.";

/** Settings that spend bits on looks, which PSNR and SSIM do not see or even count against. */
const PSY = ["psy", "psy_rd", "aq"];

function configs(r: Results): string {
  const changed = two(r) ? diffOptions(r.configs[0].settings, r.configs[1].settings).filter((d) => !["crf", "qp", "bitrate", "rc"].includes(d.name)) : [];
  const line = (i: number) => {
    const c = r.configs[i], what = c.dir ?? `${c.x264.split("/").pop()!} ${c.options}`.trim();
    return `<div>${two(r) ? `<dt><b>${"AB"[i]}</b></dt>` : ""}<dd><code title="${esc(c.dir ?? c.x264)}">${esc(what)}</code> <small>${esc(c.version)}</small></dd></div>`;
  };
  const list = changed.length ? `<p class="note">They differ in ${changed.map((d) => `<code>${esc(d.name)}</code> ${esc(d.a ?? "unset")} → ${esc(d.b ?? "unset")}`).join(", ")}.</p>`
    : two(r) ? `<p class="note">Both report the same settings${r.configs[0].dir === undefined && r.configs[0].x264 === r.configs[1].x264 ? "" : ", so any difference is in the encoder"}.</p>` : "";
  const psy = changed.some((d) => PSY.includes(d.name)) ? "Psychovisual settings differ. They trade PSNR and SSIM for looks, so the BD-rates here do not settle which is better."
    : two(r) && r.configs.some((c) => c.settings.psy === "1") ? "Psychovisual optimisation is on. It keeps detail that PSNR and SSIM do not reward, so a change that affects it can look better or worse here than it is. Compare with <code>--tune psnr</code> or <code>--tune ssim</code> on both sides as well."
    : "";
  return `<dl class="cfg">${r.configs.map((_, i) => line(i)).join("")}</dl>${list}` + (psy && `<p class="note">${psy}</p>`);
}

const seg = (label: string, act: string, items: [value: string, text: string][], now: string) =>
  `<span class="seg" role="group" aria-label="${label}">${items.map(([v, t]) => `<button type="button" data-act="${act}" data-value="${esc(v)}" aria-pressed="${v === now}">${esc(t)}</button>`).join("")}</span>`;
export const rateSwitch = (r: Results, now: number, rates = r.rates) => seg("Rate", "rate", rates.map((v) => [String(v), rateLabel(r, v)]), String(now));

interface Row {
  c: Clip;
  p: Point;
}

/** `clips` are all there are, `rows` those that have the chosen rate. */
function tiles(r: Results, clips: Clip[], rows: Row[], at: string): string {
  const over = (f: (x: Row) => number) => spread(rows.map(f)), tilesOf = (l: string[]) => `<div class="tiles">${l.join("")}</div>`;
  if (!two(r)) {
    const col = (k: string) => ONE.find((c) => c.key === k)!, m = (k: string) => over(({ c, p }) => col(k).value(c, p));
    const plain = (k: string, label: string, unit = "") => {
      const s = m(k), f = col(k).show;
      return tile(label, f(s.mean) + unit, `median ${f(s.median)}, ${f(s.min)} to ${f(s.max)}`, col(k).about);
    };
    return tilesOf([plain("density", `Bits per pixel, ${at}`), plain("psnr", `Luma PSNR, ${at}`, " dB"), plain("ssim", `Luma SSIM, ${at}`, " dB"), plain("skip", `Skipped blocks, ${at}`), plain("speed", "Frames per second")]);
  }
  const gain = spread(clips.map((c) => clipGain(c, "psnr")));
  const p2 = percent(2), better = (by: "psnr" | "ssim") => {
    const s = spread(clips.map((c) => clipBdRate(c, by)));
    if (!s.n) return ["–", FEW];
    return [p2(s.mean), `median ${p2(s.median)}, ${p2(s.min)} to ${p2(s.max)}<br>B needs fewer bits in ${s.below} of ${plural(s.n, "clip")}`];
  };
  const size = over(({ p }) => sizeChange(p)), q = (k: string) => over(({ c, p }) => TWO.find((x) => x.key === k)!.value(c, p)).mean;
  const d = over(({ p }) => differing(p)), t = spread(clips.map(clipTimeChange));
  const [bd, bdSub] = better("psnr"), [bds, bdsSub] = better("ssim");
  return tilesOf([
    tile("Luma PSNR at the same bitrate", gain.n ? `${signed(gain.mean, 2)} dB` : "–", gain.n ? `median ${signed(gain.median, 2)}, ${signed(gain.min, 2)} to ${signed(gain.max, 2)}<br>B is better in ${gain.above} of ${plural(gain.n, "clip")}` : FEW, "Change in luma PSNR from A to B, averaged over the range of bitrates both reach. Positive is better."),
    tile("BD-rate, luma PSNR", bd, bdSub, "Change in bits from A to B at the same quality, averaged over the range of qualities both reach. Negative is better."),
    tile("BD-rate, luma SSIM", bds, bdsSub, "The same with SSIM in dB as the quality"),
    tile(`Size at ${at}`, p2(size.mean), `PSNR ${db(q("dpsnr"))} dB, SSIM ${db(q("dssim"))} dB<br>smaller in ${size.below} of ${size.n}`, "The same rate setting need not give the same quality, so read size and quality together."),
    tile(`Blocks that differ at ${at}`, share(1)(d.mean), `${share(1)(d.min)} to ${share(1)(d.max)}`, "Blocks decided differently. Vectors merely inherited from changed neighbours are left out."),
    ...timed(r) ? [tile("Encoding time", percent(1)(t.mean), `${percent(0)(t.min)} to ${percent(0)(t.max)}<br>rough, as clips run side by side`, "Over all rates, tracing included")] : [],
  ]);
}

const link = (c: Clip, v: ClipsView) => `<a href="#${anchorOf(c, c.points.some((p) => p.rate === v.rate) ? v.rate : c.points[0].rate)}">${esc(c.name)}</a>`;

/** PSNR over bitrate for every clip, in the order of the table of gains. */
function graphs(r: Results, clips: Clip[], v: ClipsView): string {
  const l = clips.filter(hasGraph).map((c) => ({ c, gain: two(r) ? clipGain(c, "psnr") : NaN })).sort((a, b) => +Number.isNaN(a.gain) - +Number.isNaN(b.gain) || b.gain - a.gain || (a.c.name < b.c.name ? -1 : 1));
  const about = !l.length ? FEW : `Luma PSNR in dB over the bitrate in kb/s, which is on a logarithmic scale.${two(r) ? " The strip below has how much better B is at each bitrate." : ""} Every graph has scales of its own.`;
  const legend = two(r) && l.length ? `<div class="legend">${["a", "b"].map((s) => `<span><i class="key ${s}"></i>${s.toUpperCase()}</span>`).join("")}</div>` : "";
  return `<section class="panel box"><div class="row"><h2>Luma PSNR over bitrate</h2>${legend}</div><p class="note">${about}</p>` +
    (l.length ? `<div class="tscroll tall graphs">${l.map(({ c, gain }) => `<figure data-clip="${esc(c.name)}"><figcaption title="${esc(c.name)}">${link(c, v)}${Number.isNaN(gain) ? "" : `<small title="Average over the bitrates both reach">${signed(gain, 2)} dB</small>`}</figcaption>${graph(c)}<div class="tip" hidden></div></figure>`).join("")}</div>` : "") + "</section>";
}

/** What B gains at the same bitrate, for every clip at every rate. */
function gains(r: Results, clips: Clip[], v: ClipsView): string {
  const lines = clips.map((c) => ({ c, mean: clipGain(c, "psnr"), at: r.rates.map((x) => c.points.filter((p) => p.rate === x).map((p) => gainAt(c, p, "psnr"))[0] ?? NaN) }))
    .filter((l) => l.at.some((x) => !Number.isNaN(x))).sort((a, b) => b.mean - a.mean || (a.c.name < b.c.name ? -1 : 1));
  if (!lines.length) return "";
  const all = { mean: mean(lines.map((l) => l.mean)), at: r.rates.map((_, i) => mean(lines.map((l) => l.at[i]))) };
  const cell = (x: number, about = "") => `<td class="n${x <= -0.005 ? " bad" : ""}">${about && !Number.isNaN(x) ? about : ""}${signed(x, 2)}</td>`;
  const cells = (l: { mean: number; at: number[] }, about = "") => [...l.at, l.mean].map((x) => cell(x, about)).join("");
  const total = `Mean of ${plural(lines.length, "clip")}`, wide = Math.max(total.length, ...lines.map((l) => l.c.name.length));
  // Columns as wide as the longest heading, and plain minus signs, for wherever it is pasted.
  const heads = r.rates.map((x) => rateLabel(r, x).toLowerCase()), text = (name: string, l: string[]) => name.padEnd(wide) + l.map((x, i) => x.padStart(Math.max(heads[i].length, 5) + 3)).join("");
  const plain = [text("", heads), ...[...lines.map((l) => ({ name: l.c.name, at: l.at })), { name: total, at: all.at }].map((l) => text(l.name, l.at.map((x) => signed(x, 2).replace("−", "-").replace("–", "-"))))];
  return `<section class="panel box"><h2>Luma PSNR at the same bitrate, dB</h2><p class="note">How much better B is at the bitrate A has at each rate setting, read off the curve through B's encodes. Where that is beyond them, A's curve at B's bitrate is used instead.${lines.some((l) => isMatched(l.c)) ? " ≈ marks clips with a single pair of encodes of about the same size: it is the plain difference between the two." : ""}</p>` +
    `<div class="tscroll tall"><table class="t"><thead><tr><th>Clip</th>${r.rates.map((x) => `<th class="n">${rateLabel(r, x)}</th>`).join("")}<th class="n" title="Over the range of bitrates both reach">Average</th></tr></thead><tbody>` +
    lines.map((l) => `<tr><td class="name">${link(l.c, v)} <small>${l.c.width}×${l.c.height}</small></td>${cells(l, isMatched(l.c) ? "≈ " : "")}</tr>`).join("") +
    `<tr class="tot"><td>${total}</td>${cells(all)}</tr></tbody></table></div>` +
    `<details class="blk"><summary><h4>As text</h4></summary><pre>PSNR-Y gain at equal bitrate, dB:\n\n${esc(plain.join("\n"))}</pre></details></section>`;
}

function where(r: Results, rows: Row[], at: string): string {
  const avg = (f: (p: Point) => number[]) => GROUPS.map((_, i) => mean(rows.map(({ p }) => f(p)[i])));
  const a = avg((p) => groupShare(p.a)), b = two(r) ? avg((p) => p.b ? groupShare(p.b) : a.map(() => NaN)) : null, d = b && avg(groupChange);
  const full = Math.max(0, ...d?.map(Math.abs) ?? []), order = GROUPS.map((_, i) => i);
  const line = (i: number) => `<tr><td><i class="sw g${i}"></i>${GROUP_LABELS[GROUPS[i]]}</td><td class="n">${share(1)(a[i])}</td>` +
    (b && d ? `<td class="n">${share(1)(b[i])}</td><td class="n">${percent(2)(d[i])}</td><td class="b">${bar(d[i], full)}</td>` : "") + "</tr>";
  const total = d ? `<tr class="tot"><td>All</td><td class="n">100%</td><td class="n">100%</td><td class="n">${percent(2)(d.reduce((x, y) => x + y, 0))}</td><td></td></tr>` : "";
  return `<section class="panel box"><h2>Where the bits go at ${at}</h2><div class="tscroll"><table class="t"><thead><tr><th>Kind</th><th class="n">${b ? "A" : "Share"}</th>` +
    (b ? `<th class="n">B</th><th class="n" title="In percent of all of A's bits, so the lines add up to the change in size">Change</th><th></th>` : "") + `</tr></thead><tbody>${order.map(line).join("")}${total}</tbody></table></div>` +
    `<p class="note">Each clip counts the same.${b ? " Change is in percent of all of A's bits." : ""}</p></section>`;
}

/** Size classes from small to large. */
export function classesOf(r: Results): string[] {
  return [...new Set([...r.clips].sort((a, b) => a.width * a.height - b.width * b.height).map((c) => sizeClass(c.width, c.height)))];
}

function bySize(r: Results, rows: Row[], at: string): string {
  const cols = columnsOf(r).filter((c) => !["kbps"].includes(c.key)), sizes = classesOf(r);
  const line = (name: string, l: Row[], cls = "") => l.length ? `<tr${cls}><td>${name}</td><td class="n">${l.length}</td>${cols.map((k) => `<td class="n">${k.show(mean(l.map(({ c, p }) => k.value(c, p))))}</td>`).join("")}</tr>` : "";
  return `<section class="panel box"><h2>By picture size, means at ${at}</h2><div class="tscroll"><table class="t"><thead><tr><th>Size</th><th class="n">Clips</th>${cols.map((k) => `<th class="n" title="${esc(k.about)}">${k.head}</th>`).join("")}</tr></thead><tbody>` +
    sizes.map((s) => line(s, rows.filter(({ c }) => sizeClass(c.width, c.height) === s))).join("") + line("All", rows, ` class="tot"`) + "</tbody></table></div></section>";
}

function table(r: Results, rows: Row[], v: ClipsView, at: string): string {
  const cols = columnsOf(r), by = cols.find((c) => c.key === v.sort), sign = v.down ? -1 : 1;
  const keyed = rows.map((x) => ({ ...x, k: by ? by.value(x.c, x.p) : NaN }));
  // What has no value goes last either way.
  keyed.sort((a, b) => by && a.k !== b.k ? +Number.isNaN(a.k) - +Number.isNaN(b.k) || sign * (a.k - b.k) || 0 : (by ? 1 : sign) * (a.c.name < b.c.name ? -1 : 1));
  const full = Math.max(0, ...rows.map(({ c }) => Math.abs(clipBdRate(c, "psnr"))).filter((x) => !Number.isNaN(x)));
  const head = (key: string, text: string, about: string, cls = "") =>
    `<th${cls} aria-sort="${v.sort === key ? v.down ? "descending" : "ascending" : "none"}"><button type="button" data-act="sort" data-value="${key}" title="${esc(about)}">${text}${v.sort === key ? v.down ? " ▾" : " ▴" : ""}</button></th>`;
  const bits = (p: Point) => `<td class="b">${stack(p.a, p.b ? "A, " : "")}${p.b ? stack(p.b, "B, ") : ""}</td>`;
  const cells = (c: Clip, p: Point, each: boolean) => cols.map((k) => `<td class="n">${each && !k.each ? "" : k.show(k.value(c, p))}</td>${k.bar ? `<td class="b">${each ? "" : bar(k.value(c, p), full)}</td>` : ""}`).join("");
  const line = ({ c, p }: Row) => {
    const open = v.open.has(c.name), others = open ? [...c.points] : [];
    const more = c.points.length > 1 ? `<button type="button" class="more" data-act="open" data-value="${esc(c.name)}" aria-expanded="${open}" aria-label="All rates of ${esc(c.name)}">${open ? "▾" : "▸"}</button>` : "";
    return `<tr><td class="name">${more}<a href="#${anchorOf(c, p.rate)}">${esc(c.name)}</a> <small>${c.width}×${c.height}</small></td>${cells(c, p, false)}${bits(p)}</tr>` +
      others.map((o) => `<tr class="rate"><td class="name"><a href="#${anchorOf(c, o.rate)}">${rateLabel(r, o.rate)}</a></td>${cells(c, o, true)}${bits(o)}</tr>`).join("");
  };
  return `<section class="panel box"><h2>Clips at ${at}</h2><p class="note">Open a clip to see its frames and blocks${two(r) ? ", with A and B side by side" : ""}. ▸ lists its other rates.</p>` +
    `<div class="tscroll by-clip"><table class="t"><thead><tr>${head("name", "Clip", "Sort by name")}${cols.map((k) => head(k.key, k.head, k.about, ` class="n"`) + (k.bar ? "<th></th>" : "")).join("")}<th class="b">Bits${two(r) ? ", A over B" : ""}</th></tr></thead><tbody>${keyed.map(line).join("")}</tbody></table></div></section>`;
}

/** The whole page for the clips. */
export function clipsPage(r: Results, v: ClipsView): string {
  const at = rateLabel(r, v.rate), sizes = classesOf(r), lengths = [...new Set(r.clips.map((c) => c.frames))].sort((a, b) => a - b);
  const clips = r.clips.filter((c) => !v.size || sizeClass(c.width, c.height) === v.size), rows = clips.flatMap((c) => {
    const p = c.points.find((x) => x.rate === v.rate);
    return p ? [{ c, p }] : [];
  });
  const controls = (r.rates.length > 1 ? rateSwitch(r, v.rate) : "") + (sizes.length > 1 ? seg("Picture size", "size", [["", "All sizes"], ...sizes.map((s): [string, string] => [s, s])], v.size) : "");
  const skipped = r.skipped.length ? `<details class="blk"><summary><h4>${plural(r.skipped.length, "file")} left out</h4></summary><ul>${r.skipped.map((s) => `<li><code>${esc(s.name)}</code> ${esc(s.reason)}</li>`).join("")}</ul></details>` : "";
  return `<section class="intro"><h2>${plural(r.clips.length, "clip")}${two(r) ? ", A against B" : ""}</h2>${configs(r)}` +
    `<p class="note">${lengths.length > 1 ? `${lengths[0]} to ${lengths.at(-1)}` : lengths[0] ?? 0} frames of each at ${r.rates.map((x) => rateLabel(r, x)).join(", ")}.${r.clips.some(isCut) ? ` Some clips are longer${r.configs[0].dir === undefined ? ": <code>--frames 0</code> encodes them whole" : ""}.` : ""}</p>` +
    (r.pending ? `<p class="note"><b>Still measuring ${plural(r.pending, "pair")} of streams.</b> They appear here as they are done.</p>` : "") + "</section>" +
    `<div class="row controls">${controls}</div>` +
    (rows.length ? tiles(r, clips, rows, at) + graphs(r, clips, v) + (two(r) ? gains(r, clips, v) : "") + `<div class="pair">${where(r, rows, at)}${sizes.length > 1 && !v.size ? bySize(r, rows, at) : ""}</div>` + table(r, rows, v, at) : `<p class="note">There is nothing at ${at} yet.</p>`) + skipped;
}

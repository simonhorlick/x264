// The text side of the page: what is known of a block, a frame and a stream, as HTML.
import { Block, blocks, isIntra } from "../src/blocks.ts";
import { DIFF_KINDS, DIFF_LABELS, diffOptions } from "../src/diff.ts";
import { ZIGZAG_4x4, ZIGZAG_8x8 } from "../src/params.ts";
import { COEF_CHROMA_AC, COEF_CHROMA_DC, COEF_LUMA_DC, I_16x16, I_4x4, I_8x8, I_PCM, K_NAMES, Pic, SyntaxElement } from "../src/pic.ts";
import { FrameSummary, GROUP_OF, groupBits, GROUPS, mbBits } from "../src/summary.ts";
import { COST_NAMES, LookMb, MbAnalysis, TraceSlicetype } from "../src/trace.ts";
import { meanPsnr } from "../src/y4m.ts";
import type { FrameView, MbView, PixelView, SliceView, StreamIndex, TraceIndex } from "./engine.ts";
import {
  blockName, bytes, CHROMA_NAMES, esc, GROUP_LABELS, I16_NAMES, I4_MODES, I4_NAMES, int, num, pct, signed, TYPE_NAMES, vec,
} from "./format.ts";

/** One stream as the panels see it. */
export interface PanelSide {
  /** "A" or "B". */
  tag: string;
  name: string;
  index: StreamIndex;
  summaries: (FrameSummary | null)[];
  traceName: string | null;
  trace: TraceIndex | null;
  psnrY: Float32Array;
  psnrC: Float32Array;
  view: FrameView | null;
  pixels: PixelView | null;
}

const table = (head: string[], rows: string[], cls = "") =>
  `<div class="tscroll"><table class="t ${cls}">${head.length ? `<thead><tr>${head.map((h) => h[0] === ">" ? `<th class="n">${h.slice(1)}</th>` : `<th>${h}</th>`).join("")}</tr></thead>` : ""}<tbody>${rows.join("")}</tbody></table></div>`;
const row = (cells: (string | number)[], cls = "", numeric = 1) =>
  `<tr${cls ? ` class="${cls}"` : ""}>${cells.map((c, i) => i >= numeric ? `<td class="n">${c}</td>` : `<td>${c}</td>`).join("")}</tr>`;
const kv = (items: [string, string, string?][]) =>
  `<dl class="kv">${items.map(([k, v, s]) => `<div><dt>${k}</dt><dd>${v}${s ? ` <small>${s}</small>` : ""}</dd></div>`).join("")}</dl>`;
const swatch = (i: number) => `<i class="sw g${i}"></i>`;
const note = (s: string) => `<p class="note">${s}</p>`;

/** Sections the reader opened or closed, by key. Anything not in here is as its default says. */
export type OpenState = Map<string, boolean>;
const section = (open: OpenState, key: string, title: string, small: string, body: string, byDefault = true) =>
  `<details class="blk" data-sec="${key}"${open.get(key) ?? byDefault ? " open" : ""}><summary><h4>${title}</h4>${small ? `<small>${small}</small>` : ""}</summary>${body}</details>`;

const bar = (bits: number[]) => {
  const sum = bits.reduce((a, b) => a + b, 0);
  return sum > 0 ? `<div class="mbbar">${bits.map((b, i) => b > 0 ? `<i class="g${i}" style="flex:${b / sum}" title="${GROUP_LABELS[GROUPS[i]]}: ${b.toFixed(2)} bits"></i>` : "").join("")}</div>` : "";
};

// ---------- block ----------

/** A crop to draw into `canvas[data-thumb]` once the panel is on the page. */
export interface Thumb {
  key: string;
  what: "source" | "out" | "pred" | "residual" | "ref";
  /** Picture, for "ref". */
  id: number;
  /** Area in luma samples. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Blocks to outline within it. */
  outlines: [number, number, number, number][];
}

export interface BlockInput {
  side: PanelSide;
  other: PanelSide | null;
  mb: number;
  detail: MbView | null;
  otherDetail: MbView | null;
  /** Index into DIFF_KINDS, or -1 when there is nothing to compare. */
  kind: number;
  pinned: boolean;
  open: OpenState;
  everyElement: boolean;
  /** Which transform block's coefficients to show. */
  coefBlock: number;
}

export function blockPanel(p: BlockInput): { html: string; thumbs: Thumb[] } {
  const { side, mb, detail, open } = p, view = side.view!, { pic } = view, c = pic.cls[mb];
  const mx = mb % pic.mbW, my = Math.floor(mb / pic.mbW);
  const where = `x ${mx} · y ${my} · block ${mb}`;
  if (c > 18) {
    return { html: `<div class="ih"><div><span class="k">${where}</span><h3>Not decoded</h3></div></div>${note("Parsing stopped before this block.")}`, thumbs: [] };
  }
  const bits = groupBits(pic, mb), sum = bits.reduce((a, b) => a + b, 0), slice = view.slices[pic.sliceId[mb]];
  const h: string[] = [];
  h.push(`<div class="ih"><div><span class="k">${side.tag ? `${side.tag} · ` : ""}${where}</span><h3>${blockName(pic, mb)}</h3></div><span class="pin">${p.pinned ? "Pinned" : "Click to pin"}</span></div>`);
  h.push(kv([
    ["Bits", sum.toFixed(2), pct(sum, view.head.bytes * 8, 2)],
    ["QP", String(pic.qp[mb]), slice ? signed(pic.qp[mb] - slice.qp) : ""],
    ["Transform", c === I_PCM ? "none" : c === I_16x16 ? "4×4 + DC" : !(pic.cbp[mb] & 15) && c !== I_8x8 ? "–" : pic.t8[mb] ? "8×8" : "4×4"],
    ["CBP", c === I_PCM ? "–" : `${(pic.cbp[mb] & 15).toString(2).padStart(4, "0")} · ${pic.cbp[mb] >> 4}`, "luma · chroma"],
  ]));
  h.push(bar(bits));
  h.push(`<div class="legend">${bits.map((b, i) => b > 0 ? `<span>${swatch(i)}${GROUP_LABELS[GROUPS[i]]} <b>${b.toFixed(1)}</b></span>` : "").join("")}</div>`);

  const use = blocks(pic, mb), thumbs = thumbsOf(p, use, mx * 16, my * 16);
  h.push(`<div class="thumbs">${thumbs.map((t) => `<figure><canvas data-thumb="${t.key}" width="96" height="96"></canvas><figcaption>${captionOf(t, side)}</figcaption></figure>`).join("")}</div>`);

  if (p.other?.view && p.kind >= 0) h.push(section(open, "ab", "Against the other stream", DIFF_LABELS[DIFF_KINDS[p.kind]], against(p)));
  if (use.length) h.push(section(open, "motion", "Motion", motionNote(pic, mb, slice?.directSpatial), motion(use, view, slice, side)));
  if (c <= I_16x16) h.push(section(open, "intra", "Intra prediction", "", intraModes(pic, mb)));
  if (detail) {
    if (c !== I_PCM) h.push(coefficients(p, detail));
    h.push(elements(p, detail));
    if (detail.analysis) h.push(decision(open, detail.analysis, pic, mb));
    if (detail.look) h.push(lookahead(open, detail, view, mb));
    const mine = view.trace?.layers.filter((l) => l.layer.key.startsWith("u.") && !Number.isNaN(l.values[mb])) ?? [];
    if (mine.length) h.push(section(open, "user", "Your trace values", "", table([], mine.map((l) => row([esc(l.layer.label), num(l.values[mb], 3)])))));
  } else h.push(note("Reading the block…"));
  return { html: h.join(""), thumbs };
}

function thumbsOf(p: BlockInput, use: Block[], x: number, y: number): Thumb[] {
  const px = p.side.pixels, at = { id: -1, x, y, w: 16, h: 16, outlines: [] as Thumb["outlines"] }, out: Thumb[] = [];
  if (px?.source) out.push({ key: "source", what: "source", ...at });
  if (px) out.push({ key: "out", what: "out", ...at });
  if (px?.pred && px.pre) out.push({ key: "pred", what: "pred", ...at }, { key: "residual", what: "residual", ...at });
  // One picture per reference used, wide enough for every block taken from it.
  const refs = new Map<string, { id: number; boxes: Thumb["outlines"] }>();
  for (const b of use) {
    b.use.forEach((u, l) => {
      if (!u) return;
      const k = `l${l}r${u.idx}`, r = refs.get(k) ?? { id: u.pic, boxes: [] };
      r.boxes.push([x + b.x + u.mv[0] / 4, y + b.y + u.mv[1] / 4, b.w, b.h]);
      refs.set(k, r);
    });
  }
  for (const [key, { id, boxes }] of refs) {
    const x0 = Math.min(...boxes.map((b) => b[0])), y0 = Math.min(...boxes.map((b) => b[1]));
    const x1 = Math.max(...boxes.map((b) => b[0] + b[2])), y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
    const n = Math.min(96, Math.ceil(Math.max(x1 - x0, y1 - y0) + 8));
    out.push({ key, what: "ref", id, x: Math.round((x0 + x1 - n) / 2), y: Math.round((y0 + y1 - n) / 2), w: n, h: n, outlines: boxes });
  }
  return out;
}

function captionOf(t: Thumb, side: PanelSide): string {
  switch (t.what) {
    case "source": return "Source";
    case "out": return "Decoded";
    case "pred": return "Prediction";
    case "residual": return "Residual ×4";
  }
  const [, l, i] = /l(\d)r(\d+)/.exec(t.key)!;
  return t.id < 0 ? `List ${l}, ref ${i}: missing` : `List ${l}, ref ${i}: frame ${side.index.pics[t.id].display}`;
}

const motionNote = (pic: Pic, mb: number, spatial?: boolean) => {
  const c = pic.cls[mb];
  if (c === 6) return "vector inferred, nothing coded";
  return c === 7 || c === 18 ? `inferred, ${spatial ? "spatial" : "temporal"} direct` : "";
};

function motion(use: Block[], view: FrameView, slice: SliceView | undefined, side: PanelSide): string {
  const rows: string[] = [];
  for (const b of use) {
    b.use.forEach((u, l) => {
      if (!u) return;
      const w = slice?.weights?.w[l]?.[u.idx];
      const d = u.pic < 0 ? "missing" : `${side.index.pics[u.pic].display}`;
      const diff = u.pic < 0 ? "" : ` <small>${signed(side.index.pics[u.pic].display - view.head.display)}</small>`;
      rows.push(row([
        `${b.w}×${b.h} <small>at ${b.x},${b.y}</small>`, `L${l}`, `${u.idx}${w ? ' <span class="tag">weighted</span>' : ""}`, d + diff, vec(u.mv),
        b.derived ? "inferred" : vec([u.mv[0] - u.mvd[0], u.mv[1] - u.mvd[1]]), b.derived ? "–" : vec(u.mvd),
      ]));
    });
  }
  return table(["Block", ">List", ">Ref", ">Frame", ">Vector", ">Predicted", ">Difference"], rows);
}

function intraModes(pic: Pic, mb: number): string {
  const c = pic.cls[mb], chroma = `<p class="note">Chroma: ${CHROMA_NAMES[pic.chromaMode[mb]]}</p>`;
  if (c === I_16x16) return `<p class="note">Luma: ${I16_NAMES[pic.i16Mode[mb]]}</p>${chroma}`;
  const n = c === I_4x4 ? 4 : 2, cells: string[] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const m = pic.ipred[mb * 16 + (y * 4 + x) * (4 / n)];
      cells.push(`<span title="${I4_NAMES[m] ?? ""}">${I4_MODES[m] ?? "–"}</span>`);
    }
  }
  return `<div class="modes n${n}">${cells.join("")}</div>${chroma}`;
}

/** Transform blocks with something in them: label, position in `coef`, size, and scan order. */
function transformBlocks(pic: Pic, mb: number, coef: Int16Array | Int32Array, cabac: boolean) {
  const out: { label: string; w: number; levels: number[] }[] = [], c = pic.cls[mb];
  const add = (label: string, base: number, n: number, w: number, place: (i: number) => number) => {
    const levels = new Array<number>(n).fill(0);
    let any = false;
    for (let i = 0; i < n; i++) if (coef[base + i]) levels[place(i)] = coef[base + i], any = true;
    if (any) out.push({ label, w, levels });
  };
  const t8 = c === I_8x8 || pic.t8[mb] && c !== I_4x4 && c !== I_16x16;
  if (c === I_16x16) add("Luma DC", COEF_LUMA_DC, 16, 4, (i) => ZIGZAG_4x4[i]);
  for (let b = 0; b < 4; b++) {
    const bx = (b & 1) * 8, by = (b >> 1) * 8;
    if (t8) add(`Luma 8×8 at ${bx},${by}`, b * 64, 64, 8, (i) => ZIGZAG_8x8[cabac ? i : (i & 15) * 4 + (i >> 4)]);
    else for (let s = 0; s < 4; s++) add(`Luma 4×4 at ${bx + (s & 1) * 4},${by + (s >> 1) * 4}`, (b * 4 + s) * 16, 16, 4, (i) => ZIGZAG_4x4[i]);
  }
  for (let p = 0; p < 2; p++) {
    const name = p ? "Cr" : "Cb";
    add(`${name} DC`, COEF_CHROMA_DC + p * 4, 4, 2, (i) => i);
    for (let s = 0; s < 4; s++) add(`${name} AC at ${(s & 1) * 4},${(s >> 1) * 4}`, COEF_CHROMA_AC + (p * 4 + s) * 16, 16, 4, (i) => ZIGZAG_4x4[i]);
  }
  return out;
}

function coefficients(p: BlockInput, d: MbView): string {
  const list = transformBlocks(p.side.view!.pic, p.mb, d.coef, p.side.index.cabac);
  if (!list.length) return section(p.open, "coef", "Residual", "no coefficients", "", false);
  const i = Math.min(p.coefBlock, list.length - 1), b = list[i], n = list.reduce((s, x) => s + x.levels.filter(Boolean).length, 0);
  const options = list.map((x, k) => `<option value="${k}"${k === i ? " selected" : ""}>${x.label} (${x.levels.filter(Boolean).length})</option>`).join("");
  return section(p.open, "coef", "Residual", `${n} non-zero levels in ${list.length} ${list.length > 1 ? "blocks" : "block"}`,
    `<select id="coef-block" aria-label="Transform block">${options}</select><div class="levels w${b.w}">${b.levels.map((v) => `<span${v ? "" : ' class="z"'}>${num(v)}</span>`).join("")}</div>`);
}

const valueOf = (e: SyntaxElement) => e.name.startsWith("mvd") ? vec([(e.value + 0x8000) >> 16, e.value << 16 >> 16]) : String(e.value);

function elements(p: BlockInput, d: MbView): string {
  const rows: string[] = [];
  if (p.everyElement) {
    for (const e of d.elements) rows.push(row([`${swatch(GROUP_OF[e.kind])}${esc(e.name)}`, esc(e.at), valueOf(e), e.bins, e.bits.toFixed(3)], "", 2));
  } else {
    // Residual elements by the dozen say little one at a time.
    const sums = new Map<string, { kind: number; n: number; bins: number; bits: number; value: string }>();
    for (const e of d.elements) {
      const name = e.elem >= 0 ? `${K_NAMES[e.kind]} · ${K_NAMES[e.elem]}` : e.name, s = sums.get(name) ?? { kind: e.kind, n: 0, bins: 0, bits: 0, value: valueOf(e) };
      s.n++, s.bins += e.bins, s.bits += e.bits;
      sums.set(name, s);
    }
    for (const [name, s] of sums) rows.push(row([`${swatch(GROUP_OF[s.kind])}${esc(name)}`, s.n > 1 ? `×${s.n}` : s.value, s.bins, s.bits.toFixed(2)]));
  }
  const toggle = `<label class="inline"><input type="checkbox" id="every-element"${p.everyElement ? " checked" : ""}> List every element</label>`;
  const head = p.everyElement ? ["Element", "Where", ">Value", ">Bins", ">Bits"] : ["Element", ">Value", ">Bins", ">Bits"];
  return section(p.open, "syntax", "Syntax elements", `${d.elements.length} coded`, toggle + table(head, rows, "se"));
}

/** Column of COST_NAMES that the macroblock ended up as. */
function chosen(pic: Pic, mb: number): number {
  const c = pic.cls[mb], part = pic.part[mb];
  if (c <= I_PCM) return [10, 9, 8, 11][c];
  if (c === 6 || c === 18) return 0;
  if (c === 7) return 1;
  if (c === 5 || c === 17) return 7;
  if (part === 14) return 5;
  if (part === 15) return 6;
  return c === 12 ? 3 : c === 16 ? 4 : 2;
}

function decision(open: OpenState, a: MbAnalysis, pic: Pic, mb: number): string {
  const won = chosen(pic, mb), rows: string[] = [];
  const least = (r: Int32Array | null) => r ? Math.min(...[...r].filter((v) => v >= 0)) : 0;
  const s = least(a.satd), r = least(a.rd);
  const cell = (v: number, min: number) => v < 0 ? "–" : `${int(v)}${v > min && min > 0 ? ` <small>+${((v / min - 1) * 100).toFixed(1)}%</small>` : ""}`;
  COST_NAMES.forEach((name, i) => {
    const x = a.satd?.[i] ?? -1, y = a.rd?.[i] ?? -1;
    if (x < 0 && y < 0 && i !== won) return;
    rows.push(row([`${name}${i === won ? ' <span class="tag">chosen</span>' : ""}`, cell(x, s), cell(y, r)], i === won ? "sel" : ""));
  });
  const lines = [`A bit was worth ${a.lambda} SATD or ${num(a.lambda2, 1)} squared error. Error before deblocking: ${int(a.ssd[0])} luma, ${int(a.ssd[1])} chroma.`];
  if (!a.satd && !a.rd) lines.unshift("Settled before any costs were compared, as an early skip.");
  if (a.masked) lines.push("Intra refresh recoded this block from its own inter result.");
  return section(open, "costs", "Mode decision", "x264's costs, lower wins", (a.satd || a.rd ? table(["Mode", ">SATD", ">Rate-distortion"], rows) : "") + note(lines.join(" ")));
}

function lookahead(open: OpenState, d: MbView, view: FrameView, mb: number): string {
  const k = d.look as LookMb, f = view.trace!.frame, l = f.look!, pic = view.pic, base = f.rate?.qp ?? f.qpAvgRc;
  const steps: [string, string][] = [["Frame QP from ratecontrol", num(base, 2)], ["Adaptive quantization", signed(k.aq, 2)]];
  if (l.keptAsRef) steps.push(["MB-tree", signed(k.total - k.aq, 2)]);
  steps.push(["Wanted", num(base + k.applied, 2)], ["Coded", String(pic.qp[mb])]);
  const lists = ["intra", "list 0", "list 1", "both lists"][k.lists];
  const facts: [string, string][] = [];
  if (l.hasCosts) {
    facts.push(["Intra cost", int(k.intraCost)], ["Best cost", `${int(k.interCost)} <small>${lists}</small>`]);
    if (k.lists & 1) facts.push([`Vector, ${l.distL0} back`, vec([k.mv[0][0] * 2, k.mv[0][1] * 2])]);
    if (k.lists & 2) facts.push([`Vector, ${l.distL1} ahead`, vec([k.mv[1][0] * 2, k.mv[1][1] * 2])]);
  }
  if (l.keptAsRef) facts.push(["Cost inherited by later frames", `${int(k.propagate)}${k.scaledIntra ? ` <small>${num(k.propagate / k.scaledIntra, 1)}× its own</small>` : ""}`]);
  if (d.estimate !== null) facts.push(["Bits x264 counted", String(d.estimate)]);
  return section(open, "qp", "How the QP came about", "", table([], steps.map((s, i) => row(s, i > steps.length - 3 ? "sel" : "")))) +
    (facts.length ? section(open, "look", "Lookahead", "at half resolution", table([], facts.map((f) => row(f)))) : "");
}

function against(p: BlockInput): string {
  // A is always the baseline, whichever stream is on show.
  const [A, B] = [p.side, p.other!].sort((x, y) => x.tag < y.tag ? -1 : 1), a = A.view!.pic, b = B.view!.pic, mb = p.mb, rows: string[] = [];
  const add = (name: string, x: string, y: string) => rows.push(row([name, x, x === y ? `<span class="same">${y}</span>` : y], x === y ? "" : "chg"));
  const motionOf = (pic: Pic, s: PanelSide) => blocks(pic, mb).map((k) => k.use.map((u, l) => u ? `L${l} ${u.pic < 0 ? "?" : s.index.pics[u.pic].display}: ${vec(u.mv)}` : "").filter(Boolean).join("<br>")).join("<br>") || "–";
  const intraOf = (pic: Pic) => pic.cls[mb] === I_16x16 ? I16_NAMES[pic.i16Mode[mb]] : [...pic.ipred.subarray(mb * 16, mb * 16 + 16)].filter((_, i) => pic.cls[mb] === I_4x4 || !(i & 5)).map((m) => I4_MODES[m] ?? "–").join(" ");
  add("Type", blockName(a, mb), blockName(b, mb));
  if (blocks(a, mb).length || blocks(b, mb).length) add("Frame and vector", motionOf(a, A), motionOf(b, B));
  if (a.cls[mb] <= I_16x16 || b.cls[mb] <= I_16x16) add("Intra modes", isIntra(a.cls[mb]) ? intraOf(a) : "–", isIntra(b.cls[mb]) ? intraOf(b) : "–");
  add("QP", String(a.qp[mb]), String(b.qp[mb]));
  const ga = groupBits(a, mb), gb = groupBits(b, mb);
  ga.forEach((v, i) => (v || gb[i]) && add(`${swatch(i)}${GROUP_LABELS[GROUPS[i]]}`, v.toFixed(1), gb[i].toFixed(1)));
  const ta = mbBits(a, mb), tb = mbBits(b, mb);
  rows.push(row(["Bits", ta.toFixed(1), `${tb.toFixed(1)} <small>${signed(tb - ta, 1)}</small>`], "tot"));
  if (A.pixels?.mse && B.pixels?.mse) add("Error against source, MSE", num(A.pixels.mse[mb], 1), num(B.pixels.mse[mb], 1));
  return table(["", ">A", ">B"], rows);
}

// ---------- frame ----------

const OVERHEAD_LABELS: Record<string, string> = {
  startCodes: "Start codes", nalHeaders: "NAL headers", parameterSets: "Parameter sets", sei: "SEI messages", otherNals: "Other NAL units",
  sliceHeaders: "Slice headers", cabacAlignment: "CABAC alignment", cabacTermination: "CABAC termination", trailing: "Trailing bits",
  emulationPrevention: "Emulation prevention",
};

export function framePanel(side: PanelSide, other: PanelSide | null, counts: number[] | null, open: OpenState): string {
  const v = side.view!, { head, summary: s, pic } = v, n = pic.n, o = other?.view?.summary ?? null, h: string[] = [];
  h.push(`<div class="ih"><div><span class="k">${side.tag ? `${side.tag} · ` : ""}shown ${head.display} · coded ${head.id} · POC ${head.poc}</span><h3>${TYPE_NAMES[head.type] ?? head.type}</h3></div></div>`);
  if (v.error) h.push(`<p class="note bad">${esc(v.error)}</p>`);
  if (!s) return h.join("");
  const psnr = side.psnrY[head.id];
  h.push(kv([
    ["Size", bytes(head.bytes), `${int(head.bytes * 8)} bits`], ["Mean QP", s.qp.toFixed(2)],
    ...(Number.isNaN(psnr) ? [] : [["PSNR", num(psnr, 2), `Y · ${num(side.psnrC[head.id], 2)} C`] as [string, string, string]]),
  ]));
  h.push(kv([["Intra", pct(s.intra, n)], ["Inter", pct(s.inter, n)], ["Skip", pct(s.skip, n)]]));
  const g = GROUPS.map((k) => s.bits[k]);
  h.push(bar(g));
  const both = (mine: number, theirs: number) => side.tag === "B" ? [int(theirs), int(mine), signed(mine - theirs)] : [int(mine), int(theirs), signed(theirs - mine)];
  const rows = GROUPS.map((k, i) => row([`${swatch(i)}${GROUP_LABELS[k]}`, ...(o ? both(s.bits[k], o.bits[k]) : [int(s.bits[k]), pct(s.bits[k], head.bytes * 8)])]));
  rows.push(row(["Total", ...(o ? both(head.bytes * 8, o.bytes * 8) : [int(head.bytes * 8), ""])], "tot"));
  h.push(section(open, "f.bits", "Where the bits went", "", table(["", ...(o ? [">A", ">B", ">Change"] : [">Bits", ">Share"])], rows)));
  if (counts) {
    h.push(section(open, "f.diff", "Blocks that differ", pct(n - counts[0], n), table(["First difference", ">Blocks", ">Share"], counts.map((c, i) => row([DIFF_LABELS[DIFF_KINDS[i]], int(c), pct(c, n)])))));
  }
  const cols = s.columns.map((b, i) => [b, i]).filter(([b, i]) => b > 0 && i < 18).sort((a, b) => b[0] - a[0]);
  h.push(section(open, "f.syntax", "By syntax element", "", table(["", ">Bits"], cols.map(([b, i]) => row([`${swatch(GROUP_OF[i])}${K_NAMES[i]}`, int(b)]))) + residualSplit(s), false));
  if (v.overhead) {
    const list = Object.entries(v.overhead).filter(([, b]) => b);
    h.push(section(open, "f.over", "Headers and overhead", `${num(s.bits.overhead, 1)} bits`, table([], list.map(([k, b]) => row([OVERHEAD_LABELS[k] ?? k, num(b, 1)]))), false));
  }
  h.push(section(open, "f.refs", "References", v.slices.length > 1 ? `slice 1 of ${v.slices.length}` : "", references(v, side), v.slices[0]?.type !== 2));
  if (v.trace) h.push(ratecontrol(open, v), slicetype(open, v));
  return h.join("");
}

function residualSplit(s: FrameSummary): string {
  const rows = s.columns.map((b, i) => [b, i]).filter(([b, i]) => b > 0 && i >= 18).map(([b, i]) => row([K_NAMES[i], int(b)]));
  return rows.length ? note("The residual again, by kind of element:") + table(["", ">Bits"], rows) : "";
}

function references(v: FrameView, side: PanelSide): string {
  const s = v.slices[0];
  if (!s || s.type === 2) return note("An intra frame uses none.");
  // How much of the picture each reference predicts, counting a sample predicted from both lists twice.
  const area = [new Map<number, number>(), new Map<number, number>()], { pic } = v;
  let covered = 0;
  for (let mb = 0; mb < pic.n; mb++) {
    if (isIntra(pic.cls[mb]) || pic.sliceId[mb] !== 0) continue;
    for (let i = 0; i < 8; i++) {
      const r = pic.ref[mb * 8 + i];
      if (r >= 0) area[i >> 2].set(r, (area[i >> 2].get(r) ?? 0) + 1), covered++;
    }
  }
  const rows: string[] = [];
  s.lists.forEach((list, l) => list.forEach((id, i) => {
    const w = s.weights?.w[l]?.[i];
    const d = id < 0 ? null : side.index.pics[id];
    rows.push(row([`L${l} ref ${i}`, d ? `${d.display} <small>${d.type}, ${signed(d.display - v.head.display)}</small>` : "missing",
      w ? `×${num(w[0] / (1 << s.weights!.lumaDenom), 3)} ${signed(w[1])}` : "–", pct(area[l].get(i) ?? 0, covered)]));
  }));
  const facts = s.type === 1 ? note(`Direct mode: ${s.directSpatial ? "spatial" : "temporal"}.`) : "";
  const deblock = note(s.deblockIdc === 1 ? "Deblocking off." : `Deblocking offsets ${signed(s.alphaOffset)} : ${signed(s.betaOffset)}.`);
  return table(["", ">Frame", ">Luma weight", ">Used for"], rows) + facts + deblock;
}

function ratecontrol(open: OpenState, v: FrameView): string {
  const f = v.trace!.frame, r = f.rate;
  if (!r) return "";
  const rows: [string, string][] = [["QP the frame started at", num(r.qp, 2)]];
  if (r.vbv && Math.abs(r.qp - r.qpNoVbv) > 0.005) rows.push(["QP without VBV", num(r.qpNoVbv, 2)]);
  rows.push(["Mean QP after ratecontrol", num(f.qpAvgRc, 2)], ["Mean QP after AQ and MB-tree", num(f.qpAvg, 2)]);
  if (r.rateFactor) rows.push(["CRF asked for", num(r.rateFactor, 2)]);
  if (r.abr) rows.push(["Blurred complexity", int(r.blurredComplexity)], ["After qcomp", num(r.rceq, 1)]);
  if (r.satd > 0) rows.push(["SATD of the frame", int(r.satd)]);
  if (r.sizePlanned > 0) rows.push(["Size planned", `${int(r.sizePlanned)} bits <small>${pct(r.sizePlanned, f.size * 8, 0)} of actual</small>`]);
  if (r.vbv) {
    const full = (b: number) => `${int(b)} bits <small>${pct(b, r.bufferSize)}</small>`;
    rows.push(["VBV before", full(r.bufferBefore)], ["VBV after", full(r.bufferAfter)], ["Largest size allowed", `${int(r.sizeMaximum)} bits`]);
  }
  const mode = r.twoPass ? "second pass" : r.rateFactor ? "CRF" : r.abr ? "average bitrate" : "constant QP";
  return section(open, "f.rc", "Ratecontrol", `${mode}${r.vbv ? " with VBV" : ""}`, table([], rows.map((x) => row(x))));
}

function slicetype(open: OpenState, v: FrameView): string {
  const f = v.trace!.frame, t = f.slicetype, l = f.look, lines: string[] = [];
  if (!t) return "";
  if (t.forced !== "auto") lines.push(`Forced to ${esc(t.forced)}, by the keyframe interval or a QP file.`);
  if (t.scenecut) {
    const { intraCost: a, interCost: b, bias, gopSize } = t.scenecut, cut = b >= (1 - bias) * a;
    lines.push(`Scenecut test, ${gopSize} frames after the last keyframe: inter cost ${int(b)} against intra ${int(a)}. A cut needs ${int((1 - bias) * a)} or more, so ${cut ? "it is one" : "it is not"}.`);
  }
  if (t.scenecutRuledOut) lines.push("Ruled out as a scenecut: the frames on both sides match, so it is a flash at most.");
  if (t.adapt) lines.push(`As a P-frame ${int(t.adapt.p)}, as a B-frame ${int(t.adapt.b)}: ${t.adapt.b < t.adapt.p ? "B" : "P"} was cheaper.`);
  if (l && l.cost >= 0) lines.push(`Lookahead cost ${int(l.cost)}${l.costIntra >= 0 ? `, ${pct(l.cost, l.costIntra)} of intra` : ""}${l.distL0 ? `, predicted from ${l.distL0} back${l.distL1 ? ` and ${l.distL1} ahead` : ""}` : ""}.`);
  const plan = t.plan ? `<p class="note">Types planned: <code>${esc(t.plan.slice(0, t.planPos))}<b>${esc(t.plan[t.planPos] ?? "")}</b>${esc(t.plan.slice(t.planPos + 1))}</code></p>` : "";
  return section(open, "f.type", "Why this frame type", esc(t.type), lines.map(note).join("") + plan + costGrid(t));
}

/** Every lookahead cost computed for the frame, by reference distances. */
function costGrid(t: TraceSlicetype): string {
  const { n, costs } = t, used: [number, number][] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (costs[i * n + j] >= 0) used.push([i, j]);
  if (used.length < 2) return "";
  const js = [...new Set(used.map((u) => u[1]))].sort((a, b) => a - b), is = [...new Set(used.map((u) => u[0]))].sort((a, b) => a - b);
  return note("Lookahead costs tried, by frames back (rows) and frames ahead (columns):") +
    table(["Back", ...js.map((j) => `>${j || "none"}`)], is.map((i) => row([i || "intra", ...js.map((j) => costs[i * n + j] < 0 ? "–" : int(costs[i * n + j]))])));
}

// ---------- stream ----------

const PROFILES: Record<number, string> = { 66: "Baseline", 77: "Main", 88: "Extended", 100: "High", 110: "High 10" };

export function streamPanel(sides: PanelSide[], firstDiff: string | null, totals: number[] | null, open: OpenState): string {
  const h: string[] = [], [a, b] = sides, ix = a.index;
  const facts = (s: PanelSide): [string, string][] => {
    const i = s.index, sec = i.fps ? i.pics.length * i.fps[1] / i.fps[0] : 0;
    const done = s.summaries.filter((x) => x) as FrameSummary[], y = [...s.psnrY].filter((v) => !Number.isNaN(v));
    // Frames are gone through in the background, so until all are done these change.
    const over = (n: number) => n < i.pics.length ? ` <small>${int(n)} of ${int(i.pics.length)} frames</small>` : "";
    return [
      ["Picture", `${i.width}×${i.height}`], ["Frames", int(i.pics.length)], ["Frame rate", i.fps ? num(i.fps[0] / i.fps[1], 3).replace(/\.?0+$/, "") : "–"],
      ["Size", bytes(i.size)], ["Bitrate", sec ? `${int(i.size * 8 / sec / 1000)} kb/s` : "–"],
      ["Profile and level", `${PROFILES[i.profile] ?? i.profile} ${num(i.level / 10, 1)}`], ["Bit depth", String(i.bitDepth)], ["Entropy coder", i.cabac ? "CABAC" : "CAVLC"], ["Reference frames", String(i.refs)],
      ["Mean QP", done.length ? num(done.reduce((t, x) => t + x.qp, 0) / done.length, 2) + over(done.length) : "–"],
      ...(y.length ? [["Mean luma PSNR", num(meanPsnr(y), 3) + over(y.length)] as [string, string]] : []),
      ["Encoder trace", s.traceName ? esc(s.traceName) : "none"],
    ];
  };
  const fa = facts(a), fb = b ? new Map(facts(b)) : null;
  h.push(`<h3>${esc(a.name)}${b ? ` and ${esc(b.name)}` : ""}</h3>`);
  h.push(table(b ? ["", ">A", ">B"] : [], fa.map(([k, v]) => row([k, v, ...(fb ? [fb.get(k) ?? "–"] : [])]))));
  if (b) {
    const d = (b.index.size / ix.size - 1) * 100;
    h.push(note(d ? `B is ${num(Math.abs(d), 2)}% ${d < 0 ? "smaller" : "larger"} than A.` : "Both are the same size."));
    if (firstDiff) h.push(note(firstDiff));
    if (totals) {
      const n = totals.reduce((x, y) => x + y, 0);
      h.push(section(open, "s.diff", "Blocks that differ", pct(n - totals[0], n), table(["First difference", ">Blocks", ">Share"], totals.map((c, i) => row([DIFF_LABELS[DIFF_KINDS[i]], int(c), pct(c, n)])))));
    }
  }
  for (const s of sides) h.push(section(open, `s.types${s.tag}`, `Averages by frame type${b ? `, ${s.tag}` : ""}`, "", perType(s)));
  const oa = a.index.x264?.options ?? {}, ob = b?.index.x264?.options ?? {};
  if (b) {
    const d = diffOptions(oa, ob);
    h.push(section(open, "s.opts", "Settings that differ", `${d.length}`, d.length ? table(["", ">A", ">B"], d.map((o) => row([esc(o.name), esc(o.a ?? "–"), esc(o.b ?? "–")]))) : note("None that x264 records.")));
  }
  const all = Object.entries(oa);
  h.push(section(open, "s.all", `x264 settings${b ? ", A" : ""}`, esc(a.index.x264?.version ?? ""), all.length ? table([], all.map(([k, v]) => row([esc(k), esc(v)]))) : note("The stream does not say how it was made."), !b));
  return h.join("");
}

function perType(s: PanelSide): string {
  const by = new Map<string, FrameSummary[]>();
  for (const x of s.summaries) if (x) by.set(x.type, [...by.get(x.type) ?? [], x]);
  const rows = ["I", "i", "P", "B", "b"].filter((t) => by.has(t)).map((t) => {
    const l = by.get(t)!, mean = (f: (x: FrameSummary) => number) => l.reduce((a, x) => a + f(x), 0) / l.length;
    const n = s.index.mbW * s.index.mbH, size = mean((x) => x.bytes * 8);
    return row([TYPE_NAMES[t], l.length, bytes(mean((x) => x.bytes)), num(mean((x) => x.qp), 1), pct(mean((x) => x.skip), n), pct(mean((x) => x.bits.mvd), size), pct(mean((x) => x.bits.residual), size)]);
  });
  return table(["", ">Frames", ">Size", ">QP", ">Skip", ">Vectors", ">Residual"], rows);
}

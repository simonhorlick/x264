// PSNR over bitrate of one clip as SVG, and what the pointer reads off it.
import { bothCurves, Clip, Curve } from "../src/clips.ts";
import { num, short, signed } from "./format.ts";
import { niceStep } from "./timeline.ts";

/** Sizes in units of the drawing: the curves on top, the strip with the gain below, the bitrates at the bottom. */
export const W = 300;
const LEFT = 34, RIGHT = 8, TOP = 8, CURVES = 122, GAP = 12, STRIP = 38, FOOT = 16;
/** Room for the marks at the ends of the axes. */
const PAD = 7;
/** Radius of the marks. */
const MARK = 4;
/** The strip shows at least this many dB, so that nothing looks like nothing. */
const LEAST = 0.1;

interface Scales {
  a: Curve | null;
  b: Curve | null;
  /** Bits to kb/s, both as logarithms. */
  toRate: number;
  /** Ends of the axes; the bitrate is that of the curves, a logarithm of bits. */
  x: [number, number];
  y: [number, number];
  /** Where both curves are, or null. */
  shared: [number, number] | null;
  gain: [number, number];
  px: (x: number) => number;
  py: (y: number) => number;
  pg: (g: number) => number;
}

export const hasGraph = (c: Clip) => bothCurves(c, "psnr").some((k) => k);

const ends = (v: number[]): [number, number] => [Math.min(...v), Math.max(...v)];
const steps = (lo: number, hi: number, n: number) => Array.from({ length: n + 1 }, (_, i) => lo + (hi - lo) * i / n);

function scales(c: Clip): Scales {
  const [a, b] = bothCurves(c, "psnr"), all = [a, b].filter((k) => k) as Curve[];
  const x = ends(all.flatMap((k) => k.x)), y = ends(all.flatMap((k) => k.y));
  const lo = a && b ? Math.max(a.x[0], b.x[0]) : 0, hi = a && b ? Math.min(a.x.at(-1)!, b.x.at(-1)!) : 0, shared: [number, number] | null = hi > lo ? [lo, hi] : null;
  const [least, most] = ends([0, ...shared ? steps(...shared, 60).map((v) => b!.at(v) - a!.at(v)) : []]), gain: [number, number] = [least, Math.max(most, LEAST)];
  const at = (v: number, [lo, hi]: [number, number], from: number, to: number) => from + (hi > lo ? (v - lo) / (hi - lo) : 0.5) * (to - from);
  return {
    a, b, toRate: Math.log(c.fps / c.frames / 1000), x, y, shared, gain,
    px: (v) => at(v, x, LEFT + PAD, W - RIGHT - PAD), py: (v) => at(v, y, TOP + CURVES - PAD, TOP + PAD), pg: (v) => at(v, gain, TOP + CURVES + GAP + STRIP, TOP + CURVES + GAP + 2),
  };
}

/** Round bitrates between two logarithms. */
function rates(lo: number, hi: number): number[] {
  const out = (of: number[]) => {
    const l: number[] = [];
    for (let e = Math.floor(lo / Math.LN10); e <= hi / Math.LN10; e++) for (const m of of) if (Math.log(m * 10 ** e) >= lo && Math.log(m * 10 ** e) <= hi) l.push(m * 10 ** e);
    return l;
  };
  const fine = out([1, 2, 5]);
  if (fine.length > 6) return out([1]);
  if (fine.length > 1) return fine;
  const [from, to] = [Math.exp(lo), Math.exp(hi)], step = niceStep(to - from || 1, 3);
  return Array.from({ length: Math.max(0, Math.floor(to / step) - Math.ceil(from / step) + 1) }, (_, i) => (Math.ceil(from / step) + i) * step);
}

const f = (v: number) => v.toFixed(1);

/** The curve itself: between two points it is a cubic of the logarithm, and so just one Bézier curve. */
function path(k: Curve, s: Scales): string {
  const at = (x: number, y: number) => `${f(s.px(x))},${f(s.py(y))}`;
  return `M${at(k.x[0], k.y[0])}` + k.x.slice(1).map((x, i) => {
    const h = (x - k.x[i]) / 3;
    return `C${at(k.x[i] + h, k.y[i] + k.m[i] * h)} ${at(x - h, k.y[i + 1] - k.m[i + 1] * h)} ${at(x, k.y[i + 1])}`;
  }).join("");
}

export function graph(c: Clip): string {
  const s = scales(c), bottom = TOP + CURVES + (s.shared ? GAP + STRIP : 0), out: string[] = [];
  const text = (x: number, y: number, t: string, anchor = "end") => out.push(`<text x="${f(x)}" y="${f(y)}" text-anchor="${anchor}">${t}</text>`);
  const line = (x1: number, y1: number, x2: number, y2: number, cls = "grid") => out.push(`<line class="${cls}" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"/>`);
  for (const r of rates(s.x[0] + s.toRate, s.x[1] + s.toRate)) {
    const x = s.px(Math.log(r) - s.toRate);
    line(x, TOP, x, bottom);
    text(x, bottom + 13, r < 1000 ? String(+r.toPrecision(4)) : `${+(r / 1000).toPrecision(4)}k`, "middle");
  }
  // Not niceStep, whose 2.5 would need decimals.
  const span = s.y[1] - s.y[0], step = [0.1, 0.2, 0.5, 1, 2, 5, 10].find((t) => span / t <= 5) ?? 20;
  for (let i = Math.ceil(s.y[0] / step); i * step <= s.y[1]; i++) {
    line(LEFT, s.py(i * step), W - RIGHT, s.py(i * step));
    text(LEFT - 5, s.py(i * step) + 3.5, num(i * step, step < 1 ? 1 : 0));
  }
  if (s.shared) {
    const at = steps(...s.shared, 60), zero = f(s.pg(0)), gain = at.map((v) => s.b!.at(v) - s.a!.at(v)), points = (of: (g: number) => number) => at.map((v, i) => `${f(s.px(v))},${f(s.pg(of(gain[i])))}`).join("L");
    const area = (cls: string, of: (g: number) => number) => out.push(`<path class="${cls}" d="M${f(s.px(at[0]))},${zero}L${points(of)}L${f(s.px(at.at(-1)!))},${zero}Z"/>`);
    area("plus", (g) => Math.max(0, g));
    if (s.gain[0] < 0) area("minus", (g) => Math.min(0, g));
    line(LEFT, s.pg(0), W - RIGHT, s.pg(0), "zero");
    out.push(`<path class="gain" d="M${points((g) => g)}"/>`);
    text(LEFT - 5, s.pg(0) + 3.5, "0");
    // One more label, on the side that has more to show: the other would be too close to the zero.
    const [least, most] = s.gain, size = [5, 2, 1, 0.5, 0.2, 0.1].find((t) => t <= Math.max(-least, most))!, mark = -least > most ? -size : size;
    text(LEFT - 5, s.pg(mark) + 3.5, signed(mark, size < 1 ? 1 : 0));
  }
  for (const [k, cls] of [[s.a, "a"], [s.b, "b"]] as const) if (k) out.push(`<path class="line ${cls}" d="${path(k, s)}"/>`);
  for (const [k, cls] of [[s.a, "a"], [s.b, "b"]] as const) k?.x.forEach((x, i) => out.push(`<circle class="${cls}" cx="${f(s.px(x))}" cy="${f(s.py(k.y[i]))}" r="${MARK}"/>`));
  const [from, to] = s.x.map((x) => short(Math.exp(x + s.toRate)));
  return `<svg class="rd" viewBox="0 0 ${W} ${bottom + FOOT}" role="img" aria-label="PSNR from ${num(s.y[0], 1)} to ${num(s.y[1], 1)} dB at ${from} to ${to} kb/s">${out.join("")}<g class="probe"></g></svg>`;
}

/** What the graph of a clip says at a place between its left edge, 0, and its right one, 1. */
export function probe(c: Clip, at: number): { marks: string; text: string; right: boolean } {
  const s = scales(c), [x0, x1] = s.x, from = s.px(x0), to = s.px(x1), there = to > from ? x0 + Math.max(0, Math.min(1, (at * W - from) / (to - from))) * (x1 - x0) : x0;
  // Where one curve ends just before the other, take the last place that has both.
  const x = s.shared?.find((v) => Math.abs(s.px(v) - s.px(there)) < MARK) ?? there;
  const value = (k: Curve | null) => k?.has(x) ? k.at(x) : NaN, a = value(s.a), b = value(s.b), px = f(s.px(x)), rate = Math.exp(x + s.toRate);
  const dot = (v: number, cls: string) => Number.isNaN(v) ? "" : `<circle class="${cls}" cx="${px}" cy="${f(s.py(v))}" r="${MARK}"/>`;
  const row = (key: string, name: string, v: string) => `<tr><td>${key ? `<i class="key ${key}"></i>` : ""}${name}</td><td class="n">${v}</td></tr>`;
  return {
    marks: `<line x1="${px}" y1="${TOP}" x2="${px}" y2="${TOP + CURVES + (s.shared ? GAP + STRIP : 0)}"/>${dot(a, "a")}${dot(b, "b")}`,
    text: `<h4>${num(rate, rate < 100 ? 1 : 0)} kb/s</h4><table>${s.b ? row("a", "A", `${num(a, 2)} dB`) + row("b", "B", `${num(b, 2)} dB`) + row("", "B − A", `${signed(b - a, 2)} dB`) : row("", "PSNR", `${num(a, 2)} dB`)}</table>`,
    right: s.px(x) > (LEFT + W - RIGHT) / 2,
  };
}

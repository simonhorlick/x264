// Results of encoding a set of clips with one or two configurations, as written by
// cli_clips.ts and shown by the page, and the figures that sum them up.
import { DIFF_KINDS } from "./diff.ts";
import { GROUPS } from "./summary.ts";

export const RESULTS_VERSION = 1;
/** Where the clips are unless said otherwise. */
export const CLIPS = "/mnt/pool/testclips";

/** One encode. */
export interface Encode {
  /** Files, relative to the results. A trace is gzipped. */
  stream: string;
  trace: string | null;
  /** Bits per group of GROUPS, without the settings string x264 writes into its first frame. */
  bits: number[];
  qp: number;
  /** Macroblocks by kind. */
  intra: number;
  inter: number;
  skip: number;
  /** Mean over the frames of luma, Cb and Cr. */
  psnr: [number, number, number];
  /** Mean luma SSIM over the frames. */
  ssim: number;
  /** Wall-clock time of the encoder, 0 if not known. */
  seconds: number;
}

/** A clip encoded at one rate. */
export interface Point {
  rate: number;
  a: Encode;
  b: Encode | null;
  /** Macroblocks by kind of difference, see DIFF_KINDS. */
  diff: number[] | null;
}

export interface Clip {
  name: string;
  width: number;
  height: number;
  fps: number;
  /** Encoded, from the first on. */
  frames: number;
  /** In the clip; absent from older results. */
  total?: number;
  /** The clip itself and how much of it was encoded, header included; null if it does not come with the results. */
  source: { path: string; bytes: number } | null;
  points: Point[];
}

export interface Config {
  /** The directory the streams were found in, for encodes that "deno task clips" did not make. The next two are empty then. */
  dir?: string;
  x264: string;
  /** As given on the command line. */
  options: string;
  /** As the encoder states them. */
  version: string;
  settings: Record<string, string>;
}

export interface Results {
  version: number;
  made: string;
  configs: Config[];
  /** Option that sets the rate, and its values. */
  mode: "crf" | "qp" | "bitrate";
  rates: number[];
  clips: Clip[];
  skipped: { name: string; reason: string }[];
  /** Pairs of streams still to be measured. */
  pending?: number;
}

/** Whether only the beginning of a clip was encoded. */
export const isCut = (c: Clip) => c.total !== undefined && c.total > c.frames;

export const rateLabel = (r: Pick<Results, "mode">, v: number) => r.mode === "bitrate" ? `${v} kb/s` : `${r.mode.toUpperCase()} ${v}`;

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
export const totalBits = (e: Encode) => sum(e.bits);
export const kbps = (c: Clip, e: Encode) => totalBits(e) * c.fps / c.frames / 1000;
/** SSIM on the logarithmic scale that x264 prints. */
export const ssimDb = (ssim: number) => ssim < 1 ? -10 * Math.log10(1 - ssim) : Infinity;

const SIZES: [string, number][] = [["QCIF", 99], ["SIF", 330], ["CIF", 396], ["480p", 1620], ["4CIF", 1584], ["720p", 3600], ["1080p", 8160], ["UHD", 32400], ["4K", 34560]];
/** Common name for a picture size. */
export function sizeClass(w: number, h: number): string {
  const mbs = Math.ceil(w / 16) * Math.ceil(h / 16), near = SIZES.find(([, n]) => n === mbs);
  return near ? near[0] : `${w}×${h}`;
}

// ---------- rate against quality ----------

/** Slopes of a monotone piecewise cubic through the points (Fritsch and Carlson's method, as in the usual BD-rate scripts). */
function slopes(x: number[], y: number[]): number[] {
  const n = x.length, h = x.slice(1).map((v, i) => v - x[i]), d = h.map((v, i) => (y[i + 1] - y[i]) / v);
  if (n === 2) return [d[0], d[0]];
  const end = (h0: number, h1: number, d0: number, d1: number) => {
    const m = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
    if (m * d0 <= 0) return 0;
    return d0 * d1 <= 0 && Math.abs(m) > 3 * Math.abs(d0) ? 3 * d0 : m;
  };
  const m = [end(h[0], h[1], d[0], d[1])];
  for (let i = 1; i < n - 1; i++) {
    const p = 2 * h[i] + h[i - 1], q = h[i] + 2 * h[i - 1];
    m.push(d[i - 1] * d[i] <= 0 ? 0 : (p + q) / (p / d[i - 1] + q / d[i]));
  }
  return [...m, end(h[n - 2], h[n - 3], d[n - 2], d[n - 3])];
}

/** Coefficients of that curve from point `i` to the next, as a polynomial of the distance from it. */
function piece(x: number[], y: number[], m: number[], i: number): [number, number, number, number] {
  const h = x[i + 1] - x[i], d = (y[i + 1] - y[i]) / h;
  return [y[i], m[i], (3 * d - 2 * m[i] - m[i + 1]) / h, (m[i] + m[i + 1] - 2 * d) / (h * h)];
}

/** Integral of that curve from `lo` to `hi`, both within its range. */
function area(x: number[], y: number[], lo: number, hi: number): number {
  const m = slopes(x, y);
  let s = 0;
  for (let i = 0; i + 1 < x.length; i++) {
    const a = Math.max(lo, x[i]), b = Math.min(hi, x[i + 1]);
    if (a >= b) continue;
    const [p, q, r, t] = piece(x, y, m, i), at = (v: number) => v * (p + v * (q / 2 + v * (r / 3 + v * t / 4)));
    s += at(b - x[i]) - at(a - x[i]);
  }
  return s;
}

/** Value of that curve at `v`, which is within its range. */
function valueAt(x: number[], y: number[], m: number[], v: number): number {
  let i = 0;
  while (i + 2 < x.length && v > x[i + 1]) i++;
  const [p, q, r, t] = piece(x, y, m, i), d = v - x[i];
  return p + d * (q + d * (r + d * t));
}

/**
 * Bjøntegaard delta rate: how many percent more bits B needs than A for the same quality, averaged over the
 * qualities both reach. NaN without two points each, or when quality does not rise with rate.
 */
export function bdRate(a: [rate: number, quality: number][], b: [rate: number, quality: number][]): number {
  const curve = (p: [number, number][]) => {
    const s = p.filter(([r, q]) => r > 0 && Number.isFinite(q)).sort((x, y) => x[0] - y[0]);
    return { q: s.map((v) => v[1]), r: s.map((v) => Math.log(v[0])) };
  };
  const [ca, cb] = [curve(a), curve(b)];
  for (const c of [ca, cb]) if (c.q.length < 2 || c.q.some((v, i) => i && v <= c.q[i - 1])) return NaN;
  const lo = Math.max(ca.q[0], cb.q[0]), hi = Math.min(ca.q.at(-1)!, cb.q.at(-1)!);
  if (hi <= lo) return NaN;
  return (Math.exp((area(cb.q, cb.r, lo, hi) - area(ca.q, ca.r, lo, hi)) / (hi - lo)) - 1) * 100;
}

export type Quality = "psnr" | "ssim";
const qualityOf = (e: Encode, by: Quality) => by === "psnr" ? e.psnr[0] : ssimDb(e.ssim);
export function clipBdRate(c: Clip, by: Quality): number {
  if (c.points.some((p) => !p.b)) return NaN;
  const q = (e: Encode) => qualityOf(e, by);
  const curve = (side: "a" | "b") => c.points.map((p): [number, number] => [totalBits(p[side]!), q(p[side]!)]);
  return bdRate(curve("a"), curve("b"));
}

/** Quality over the natural logarithm of the size in bits, as a piecewise cubic through the encodes. */
export interface Curve {
  x: number[];
  y: number[];
  /** Slopes at these points. */
  m: number[];
  has: (x: number) => boolean;
  at: (x: number) => number;
}
/** Null without two points. */
function qualityCurve(encodes: (Encode | null)[], by: Quality): Curve | null {
  const s = encodes.flatMap((e) => e && Number.isFinite(qualityOf(e, by)) ? [[Math.log(totalBits(e)), qualityOf(e, by)]] : []).sort((a, b) => a[0] - b[0]);
  const l = s.filter((v, i) => !i || v[0] > s[i - 1][0]), x = l.map((v) => v[0]);
  if (l.length < 2) return null;
  const y = l.map((v) => v[1]), m = slopes(x, y);
  return { x, y, m, has: (v) => v >= x[0] && v <= x.at(-1)!, at: (v) => valueAt(x, y, m, v) };
}
export const bothCurves = (c: Clip, by: Quality): [a: Curve | null, b: Curve | null] => [qualityCurve(c.points.map((p) => p.a), by), qualityCurve(c.points.map((p) => p.b), by)];

/** Percent two encodes may differ in size to pass as having the same. One percent is worth some 0.05 dB. */
const MATCHED = 2;
/** Whether there is nothing but one pair of encodes to go by, and that was made to have the same size. */
export const isMatched = (c: Clip) => c.points.length === 1 && Math.abs(sizeChange(c.points[0])) < MATCHED;

/**
 * How many dB better B is at the same bitrate. The two encodes of a point differ in size, so one of them is
 * compared with the curve through the other side's points: at the bitrate of A, or where B's curve does not
 * reach that, at the bitrate of B. NaN if neither can be done, as with a single rate unless the sizes match.
 */
export function gainAt(c: Clip, p: Point, by: Quality): number {
  if (!p.b) return NaN;
  if (isMatched(c)) return qualityOf(p.b, by) - qualityOf(p.a, by);
  const [a, b] = bothCurves(c, by), [xa, xb] = [p.a, p.b].map((e) => Math.log(totalBits(e)));
  if (b?.has(xa)) return b.at(xa) - qualityOf(p.a, by);
  return a?.has(xb) ? qualityOf(p.b, by) - a.at(xb) : NaN;
}

/** The same averaged over the bitrates both reach (Bjøntegaard delta PSNR). */
export function clipGain(c: Clip, by: Quality): number {
  if (isMatched(c)) return gainAt(c, c.points[0], by);
  const [a, b] = bothCurves(c, by);
  if (!a || !b) return NaN;
  const lo = Math.max(a.x[0], b.x[0]), hi = Math.min(a.x.at(-1)!, b.x.at(-1)!);
  return hi > lo ? (area(b.x, b.y, lo, hi) - area(a.x, a.y, lo, hi)) / (hi - lo) : NaN;
}

// ---------- change from A to B at one rate ----------

/** Percent. */
export const sizeChange = (p: Point) => p.b ? (totalBits(p.b) / totalBits(p.a) - 1) * 100 : NaN;
export const timeChange = (p: Point) => p.b ? (p.b.seconds / p.a.seconds - 1) * 100 : NaN;
/** Percent of macroblocks that were decided differently. Vectors merely inherited from changed neighbours are left out. */
export function differing(p: Point): number {
  if (!p.diff) return NaN;
  const same = p.diff[0] + p.diff[DIFF_KINDS.indexOf("inherited")];
  return (1 - same / sum(p.diff)) * 100;
}
/** Change of each group in percent of all of A's bits, so that they add up to the change in size. */
export const groupChange = (p: Point) => GROUPS.map((_, i) => p.b ? (p.b.bits[i] - p.a.bits[i]) / totalBits(p.a) * 100 : NaN);
/** Percent of the bits. */
export const groupShare = (e: Encode) => e.bits.map((b) => b / totalBits(e) * 100);

/** Mean over the time of all rates: a single encode is too short to time well. */
export function clipTimeChange(c: Clip): number {
  if (!c.points.length || c.points.some((p) => !p.b || !p.a.seconds)) return NaN;
  return (sum(c.points.map((p) => p.b!.seconds)) / sum(c.points.map((p) => p.a.seconds)) - 1) * 100;
}

export interface Spread {
  n: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  below: number;
  above: number;
}
/** Each clip counts the same. Values that are not a number are left out. */
export function spread(values: number[]): Spread {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b), n = v.length;
  return {
    n, mean: n ? sum(v) / n : NaN, median: n ? (v[(n - 1) >> 1] + v[n >> 1]) / 2 : NaN, min: v[0] ?? NaN, max: v[n - 1] ?? NaN,
    below: v.filter((x) => x < 0).length, above: v.filter((x) => x > 0).length,
  };
}
export const mean = (values: number[]) => spread(values).mean;

/** A clip as an anchor: letters, digits, dots, dashes and underscores only. */
export const anchorOf = (c: Clip, rate: number) => `${c.name.replace(/[^\w.-]/g, "_")}-${rate}`;

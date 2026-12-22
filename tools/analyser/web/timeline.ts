// The chart of bits per frame, with one more figure per frame below it.
import { FrameSummary, GROUPS } from "../src/summary.ts";
import { short } from "./format.ts";

/** Colours taken from the page's style sheet, so that both themes work. */
export interface Theme {
  groups: string[];
  ink: string;
  ink2: string;
  muted: string;
  grid: string;
  axis: string;
  surface: string;
  sel: string;
  wash: string;
}

export interface Track {
  key: string;
  label: string;
  unit: string;
  digits: number;
  /** Starts at the smallest value rather than at zero. */
  floating?: boolean;
  /** Per stream, by display position; NaN where there is none. */
  values: Float32Array[];
}

export interface Timeline {
  /** Size of the visible part in CSS pixels. */
  w: number;
  h: number;
  dpr: number;
  scroll: number;
  /** Width of a column. */
  col: number;
  /** Display positions from left to right. */
  columns: number[];
  /** Per stream, by display position; null until scanned. */
  sides: (FrameSummary | null)[][];
  share: boolean;
  track: Track | null;
  /** Display positions, or -1. */
  current: number;
  hover: number;
  /** Largest frame in bits, over all streams. */
  peak: number;
}

export const GUTTER = 46;
const PAD = 8, TYPES = 16, TRACK = 44, NUMBERS = 15, GAP = 10;
const FONT = '"IBM Plex Mono",ui-monospace,Menlo,Consolas,monospace';

export const heightOf = (compare: boolean, track: boolean) => PAD + (compare ? 2 * 78 + TYPES * 2 : 116 + TYPES) + (track ? GAP + TRACK : 0) + NUMBERS;

/** Column under a point, as an index into `columns`, or -1. */
export function columnAt(t: Pick<Timeline, "scroll" | "col" | "columns">, x: number): number {
  const i = Math.floor((x - GUTTER + t.scroll) / t.col);
  return x >= GUTTER && i >= 0 && i < t.columns.length ? i : -1;
}

/** A round axis step giving about `n` divisions. */
export function niceStep(max: number, n: number): number {
  const raw = max / n, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

const total = (s: FrameSummary | null) => s ? s.bytes * 8 : 0;

export function drawTimeline(g: CanvasRenderingContext2D, t: Timeline, c: Theme) {
  const { w, dpr, col, columns } = t, compare = t.sides.length > 1, plot = compare ? 78 : 116;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.setLineDash([]);
  g.clearRect(0, 0, w, t.h);
  const top = PAD + plot, below = top + TYPES * (compare ? 2 : 1), peak = t.share ? 1 : t.peak || 1;
  const trackTop = below + (compare ? plot : 0) + GAP, bottom = t.track ? trackTop + TRACK : below + (compare ? plot : 0);
  const left = (i: number) => GUTTER + i * col - t.scroll;
  const first = Math.max(0, Math.floor(t.scroll / col)), last = Math.min(columns.length, Math.ceil((t.scroll + w - GUTTER) / col));

  g.font = `10px ${FONT}`;
  g.textBaseline = "middle", g.textAlign = "right";
  const step = t.share ? 0.5 : niceStep(peak, compare ? 2 : 3);
  g.fillStyle = c.grid;
  const marks: [number, number][] = [];
  for (let v = step; v <= peak * 1.001; v += step) {
    const d = Math.round(v / peak * plot);
    marks.push([top - d, v]);
    if (compare) marks.push([below + d, v]);
  }
  for (const [y] of marks) g.fillRect(GUTTER, y, w - GUTTER, 1);

  g.save();
  g.beginPath();
  g.rect(GUTTER, 0, w - GUTTER, t.h);
  g.clip();
  const band = (display: number, color: string) => {
    const i = columns.indexOf(display);
    g.fillStyle = color;
    if (i >= 0) g.fillRect(Math.floor(left(i)), 0, Math.max(1, Math.ceil(col)), bottom);
  };
  if (t.hover >= 0 && t.hover !== t.current) band(t.hover, c.wash);
  if (t.current >= 0) band(t.current, c.sel);

  const gap = col >= 6 ? 2 : col >= 3 ? 1 : 0;
  t.sides.forEach((side, k) => {
    const y0 = k ? below : top, dir = k ? 1 : -1;
    const bar = (s: FrameSummary, x: number, width: number) => {
      const scale = plot / (t.share ? total(s) : peak);
      let sum = 0;
      GROUPS.forEach((group, i) => {
        const a = Math.round(sum * scale);
        sum += s.bits[group];
        const b = Math.round(sum * scale);
        // A line of background between segments, where there is room for one.
        const h = b - a - (gap && b - a > 3 && i < GROUPS.length - 1 ? 1 : 0);
        if (h <= 0) return;
        g.fillStyle = c.groups[i];
        g.fillRect(x, dir > 0 ? y0 + a : y0 - a - h, width, h);
      });
    };
    if (col >= 1) {
      for (let i = first; i < last; i++) {
        const s = side[columns[i]], x = Math.round(left(i)) + (gap >> 1);
        if (s) bar(s, x, Math.max(1, Math.round(left(i + 1)) - Math.round(left(i)) - gap));
      }
      return;
    }
    // Several frames to a pixel: show the largest, as averages would hide it.
    for (let x = GUTTER; x < w; x++) {
      const from = Math.floor((x - GUTTER + t.scroll) / col), to = Math.min(columns.length, Math.max(from + 1, Math.floor((x + 1 - GUTTER + t.scroll) / col)));
      let best: FrameSummary | null = null;
      for (let i = from; i < to; i++) if (total(side[columns[i]]) > total(best)) best = side[columns[i]];
      if (best) bar(best, x, 1);
    }
  });
  g.fillStyle = c.axis;
  g.fillRect(GUTTER, top, w - GUTTER, 1);
  if (compare) g.fillRect(GUTTER, below - 1, w - GUTTER, 1);

  g.textAlign = "center";
  if (col >= 7) {
    g.font = `500 11px ${FONT}`;
    t.sides.forEach((side, k) => {
      for (let i = first; i < last; i++) {
        const s = side[columns[i]];
        if (!s) continue;
        const other = compare && t.sides[1 - k][columns[i]];
        g.fillStyle = s.type === "I" || other && other.type !== s.type ? c.ink : c.muted;
        g.fillText(s.type, left(i) + col / 2, top + TYPES * (k + 0.5) + 1);
      }
    });
  }

  if (t.track) {
    const [lo, hi] = rangeOf(t.track), y = (v: number) => trackTop + TRACK - 2 - (v - lo) / (hi - lo) * (TRACK - 6);
    g.lineWidth = 1.5, g.lineJoin = "round";
    t.track.values.forEach((values, k) => {
      g.strokeStyle = g.fillStyle = k ? c.muted : c.ink;
      g.setLineDash(k ? [4, 3] : []);
      g.beginPath();
      let open = false;
      for (let i = Math.max(0, first - 1); i < Math.min(columns.length, last + 1); i++) {
        const v = values[columns[i]], x = left(i) + col / 2;
        if (Number.isNaN(v)) {
          open = false;
          continue;
        }
        if (open) g.lineTo(x, y(v));
        else g.moveTo(x, y(v));
        open = true;
      }
      g.stroke();
      const i = columns.indexOf(t.hover >= 0 ? t.hover : t.current), v = values[columns[i]];
      if (i < 0 || !(v === v)) return;
      g.beginPath();
      g.arc(left(i) + col / 2, y(v), 3, 0, 7);
      g.fill();
    });
    g.setLineDash([]);
  }

  g.font = `10px ${FONT}`;
  g.fillStyle = c.muted;
  const every = Math.max(1, niceStep(columns.length, Math.max(1, columns.length * col / 60)));
  for (let i = first; i < last; i++) if (i % Math.ceil(every) === 0) g.fillText(String(columns[i]), left(i) + col / 2, bottom + 9);
  g.restore();

  g.textAlign = "right";
  g.fillStyle = c.muted;
  for (const [y, v] of marks) g.fillText(t.share ? `${v * 100}%` : short(v), GUTTER - 6, y);
  if (compare) {
    g.font = `500 11px ${FONT}`, g.fillStyle = c.ink;
    g.fillText("A", GUTTER - 6, top + TYPES * 0.5 + 1);
    g.fillText("B", GUTTER - 6, top + TYPES * 1.5 + 1);
  }
  if (t.track) {
    const [lo, hi] = rangeOf(t.track);
    g.font = `10px ${FONT}`, g.fillStyle = c.muted;
    g.fillText(short(hi, t.track.digits), GUTTER - 6, trackTop + 5);
    g.fillText(short(lo, t.track.digits), GUTTER - 6, trackTop + TRACK - 4);
    g.fillStyle = c.grid;
    g.fillRect(GUTTER, trackTop + TRACK - 1, w - GUTTER, 1);
  }
}

export function rangeOf(t: Track): [number, number] {
  let lo = t.floating ? Infinity : 0, hi = -Infinity;
  for (const s of t.values) {
    for (const v of s) {
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (hi === -Infinity) return [0, 1];
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

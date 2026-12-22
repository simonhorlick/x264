// Draws a frame and everything laid over it.
import { blocks, isIntra, isSkip } from "../src/blocks.ts";
import { I_4x4, I_8x8, MB_NONE, Pic } from "../src/pic.ts";
import type { Planes } from "../src/recon.ts";
import { blockTag, isInferred, short } from "./format.ts";
import type { Layer } from "./layers.ts";

type Rgb = [number, number, number];
const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
export const SEQUENTIAL = ["#cde2fb", "#9ec5f4", "#6da7ec", "#3987e5", "#256abf", "#184f95", "#0d366b"].map(hex);
export const DIVERGING = ["#2a78d6", "#d9d9d5", "#e34948"].map(hex);

/** Colour at t in 0..1 along evenly spaced stops. */
export function ramp(stops: Rgb[], t: number): Rgb {
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), u = x - i;
  return stops[i].map((a, k) => Math.round(a + (stops[i + 1][k] - a) * u)) as Rgb;
}
export const gradient = (stops: Rgb[]) => `linear-gradient(90deg,${stops.map((c) => `rgb(${c})`).join(",")})`;

/** Limited-range Y'CbCr to RGBA. The matrix is the usual guess from the picture size. */
export function planesToRgba(p: Planes, out: Uint8ClampedArray, hd = p.h >= 720) {
  const rv = hd ? 1.793 : 1.596, gu = hd ? 0.213 : 0.392, gv = hd ? 0.533 : 0.813, bu = hd ? 2.112 : 2.017;
  const s = 1 / (1 << (p.depth - 8));
  for (let y = 0, i = 0, o = 0; y < p.h; y++) {
    const c = (y >> 1) * (p.w >> 1);
    for (let x = 0; x < p.w; x++, i++, o += 4) {
      const l = 1.164 * (p.y[i] * s - 16), u = p.u[c + (x >> 1)] * s - 128, v = p.v[c + (x >> 1)] * s - 128;
      out[o] = l + rv * v, out[o + 1] = l - gu * u - gv * v, out[o + 2] = l + bu * u, out[o + 3] = 255;
    }
  }
}

/** Luma difference around mid-grey, in steps of 8 bits whatever the depth of either. */
export function differenceToRgba(a: Planes, b: Planes, gain: number, out: Uint8ClampedArray) {
  const p = gain / (1 << (a.depth - 8)), q = gain / (1 << (b.depth - 8));
  for (let i = 0, o = 0; i < a.y.length; i++, o += 4) {
    out[o] = out[o + 1] = out[o + 2] = 128 + a.y[i] * p - b.y[i] * q;
    out[o + 3] = 255;
  }
}

export interface Scale {
  lo: number;
  hi: number;
  /** Some values are off the end of the scale. */
  clipped: boolean;
}

/** Range to colour a layer over. The top 1% is allowed to saturate, or a single costly block would flatten the rest. */
export function scaleOf(values: Float32Array, layer: Layer): Scale {
  const v = values.filter((x) => !Number.isNaN(x));
  if (!v.length) return { lo: 0, hi: 1, clipped: false };
  if (layer.signed) {
    const m = v.map(Math.abs).sort(), top = m[m.length - 1], hi = m[Math.floor((m.length - 1) * 0.99)] || top || 1;
    return { lo: -hi, hi, clipped: hi < top };
  }
  v.sort();
  const top = v[v.length - 1], lo = layer.floating ? v[0] : Math.min(0, v[0]);
  const hi = v[Math.floor((v.length - 1) * 0.99)], end = hi > lo ? hi : top > lo ? top : lo + 1;
  return { lo, hi: end, clipped: end < top };
}

/** Colours of the prediction tint, by how a block gets its samples. */
export const TINTS = [
  { key: "intra", label: "Intra", color: "#eb6834" },
  { key: "l0", label: "List 0", color: "#2a78d6" },
  { key: "l1", label: "List 1", color: "#1baf7a" },
  { key: "bi", label: "Both lists", color: "#e87ba4" },
  { key: "direct", label: "Direct", color: "#eda100" },
  { key: "skip", label: "Skip", color: "#a2a7af" },
];
const TINT = Object.fromEntries(TINTS.map((t) => [t.key, `rgba(${hex(t.color)},.62)`]));

export interface View {
  /** Canvas size in CSS pixels. */
  w: number;
  h: number;
  dpr: number;
  /** CSS pixels per luma sample. */
  zoom: number;
  /** Luma position of the top left corner. */
  x: number;
  y: number;
}

export interface Scene {
  view: View;
  base: CanvasImageSource | null;
  mbW: number;
  mbH: number;
  /** Left, right, top, bottom, in units of two samples. */
  crop: [number, number, number, number];
  pic: Pic;
  heat: { layer: Layer; values: Float32Array; scale: Scale } | null;
  tint: boolean;
  partitions: boolean;
  types: boolean;
  vectors: boolean;
  /** Kind of difference per macroblock, to dim the ones that agree. */
  kinds: Uint8Array | null;
  pin: number;
  hover: number;
}

/** Corner blocks of the visible area: [x0, y0, x1, y1), in macroblocks. */
export function visible(s: Pick<Scene, "view" | "mbW" | "mbH">): [number, number, number, number] {
  const { x, y, w, h, zoom } = s.view;
  return [
    Math.max(0, Math.floor(x / 16)), Math.max(0, Math.floor(y / 16)),
    Math.min(s.mbW, Math.ceil((x + w / zoom) / 16)), Math.min(s.mbH, Math.ceil((y + h / zoom) / 16)),
  ];
}

const FONT = '"IBM Plex Mono",ui-monospace,Menlo,Consolas,monospace';

export function draw(g: CanvasRenderingContext2D, s: Scene) {
  const { view: v, pic, mbW } = s, d = v.dpr, z = v.zoom * d, B = 16 * z, block = 16 * v.zoom;
  const X = (x: number) => (x - v.x) * z, Y = (y: number) => (y - v.y) * z;
  const [x0, y0, x1, y1] = visible(s);
  const each = (f: (mb: number, x: number, y: number) => void) => {
    for (let my = y0; my < y1; my++) for (let mx = x0; mx < x1; mx++) f(my * mbW + mx, mx * 16, my * 16);
  };
  g.setLineDash([]);
  g.clearRect(0, 0, v.w * d, v.h * d);
  if (s.base) {
    g.imageSmoothingEnabled = v.zoom < 2;
    g.drawImage(s.base, X(0), Y(0), mbW * B, s.mbH * B);
  } else {
    g.fillStyle = "#22262b";
    g.fillRect(X(0), Y(0), mbW * B, s.mbH * B);
  }

  // Whole device pixels, or adjacent translucent blocks would show seams.
  const cell = (x: number, y: number, w: number, h: number) => {
    const a = Math.round(X(x)), b = Math.round(Y(y));
    g.fillRect(a, b, Math.round(X(x + w)) - a, Math.round(Y(y + h)) - b);
  };
  if (s.tint) {
    each((mb, x, y) => {
      const c = pic.cls[mb];
      if (c === MB_NONE) return;
      if (isIntra(c) || isSkip(c)) {
        g.fillStyle = TINT[isIntra(c) ? "intra" : "skip"];
        return cell(x, y, 16, 16);
      }
      for (const b of blocks(pic, mb)) {
        g.fillStyle = TINT[b.derived ? "direct" : b.use[0] && b.use[1] ? "bi" : b.use[0] ? "l0" : "l1"];
        cell(x + b.x, y + b.y, b.w, b.h);
      }
    });
  }
  if (s.heat) {
    const { values, scale, layer } = s.heat, stops = layer.signed ? DIVERGING : SEQUENTIAL;
    each((mb, x, y) => {
      if (Number.isNaN(values[mb])) return;
      g.fillStyle = `rgba(${ramp(stops, (values[mb] - scale.lo) / (scale.hi - scale.lo))},.84)`;
      cell(x, y, 16, 16);
    });
  }

  if (s.partitions && block >= 6) {
    g.lineWidth = d;
    g.strokeStyle = "rgba(0,0,0,.34)";
    g.beginPath();
    for (let x = x0; x <= x1; x++) line(g, Math.round(X(x * 16)) + 0.5, Y(y0 * 16), 0, (y1 - y0) * B);
    for (let y = y0; y <= y1; y++) line(g, X(x0 * 16), Math.round(Y(y * 16)) + 0.5, (x1 - x0) * B, 0);
    g.stroke();
    if (block >= 12) {
      g.strokeStyle = "rgba(255,255,255,.8)";
      g.beginPath();
      each((mb, x, y) => {
        const c = pic.cls[mb], step = c === I_4x4 ? 4 : c === I_8x8 ? 8 : 0;
        for (let i = step; i && i < 16; i += step) line(g, X(x + i), Y(y), 0, B), line(g, X(x), Y(y + i), B, 0);
        if (step || isInferred(c)) return;
        for (const b of blocks(pic, mb)) {
          if (b.x) line(g, X(x + b.x), Y(y + b.y), 0, b.h * z);
          if (b.y) line(g, X(x + b.x), Y(y + b.y), b.w * z, 0);
        }
      });
      g.stroke();
    }
  }

  if (s.vectors && block >= 6) {
    g.lineCap = "round";
    // Inferred vectors first and fainter, then a dark edge under every coded one.
    for (const pass of [0, 1, 2]) {
      g.lineWidth = (pass === 1 ? 3.2 : pass ? 1.3 : 1) * d;
      g.strokeStyle = g.fillStyle = pass === 1 ? "rgba(0,0,0,.55)" : pass ? "#fff" : "rgba(255,255,255,.5)";
      each((mb, x, y) => {
        for (const b of blocks(pic, mb)) {
          if (b.derived !== (pass === 0)) continue;
          const cx = X(x + b.x + b.w / 2), cy = Y(y + b.y + b.h / 2);
          b.use.forEach((u, l) => {
            if (!u) return;
            g.setLineDash(l ? [3 * d, 3 * d] : []);
            g.beginPath();
            line(g, cx, cy, u.mv[0] / 4 * z, u.mv[1] / 4 * z);
            g.stroke();
          });
          if (!pass) continue;
          g.beginPath();
          g.arc(cx, cy, (pass === 1 ? 2.4 : 1.6) * d, 0, 7);
          g.fill();
        }
      });
    }
    g.setLineDash([]);
  }

  if (s.kinds) {
    const kinds = s.kinds;
    g.fillStyle = "rgba(5,6,7,.6)";
    each((mb, x, y) => kinds[mb] || cell(x, y, 16, 16));
    // Inherited vectors are only a consequence of a difference elsewhere, so they get no outline.
    const inset = Math.min(1.5, block / 8) * d;
    g.lineWidth = inset, g.strokeStyle = "#fff";
    each((mb, x, y) => {
      if (kinds[mb] && kinds[mb] < 5) g.strokeRect(X(x) + inset, Y(y) + inset, B - 2 * inset, B - 2 * inset);
    });
  }

  const [l, r, t, b] = s.crop.map((c) => c * 2), W = mbW * 16, H = s.mbH * 16;
  if (l || r || t || b) {
    g.fillStyle = "rgba(5,6,7,.72)";
    if (t) g.fillRect(X(0), Y(0), W * z, t * z);
    if (b) g.fillRect(X(0), Y(H - b), W * z, b * z);
    if (l) g.fillRect(X(0), Y(t), l * z, (H - t - b) * z);
    if (r) g.fillRect(X(W - r), Y(t), r * z, (H - t - b) * z);
  }

  g.lineJoin = "round";
  const text = (str: string, x: number, y: number) => {
    g.lineWidth = 3 * d, g.strokeStyle = "rgba(0,0,0,.6)";
    g.strokeText(str, x, y);
    g.fillStyle = "#fff";
    g.fillText(str, x, y);
  };
  const size = Math.round(Math.min(12, block * 0.3) * d);
  g.font = `500 ${size}px ${FONT}`;
  if (s.types && block >= 24) {
    g.textBaseline = "top", g.textAlign = "left";
    each((mb, x, y) => {
      const tag = blockTag(pic, mb);
      if (tag) text(tag, X(x) + 3 * d, Y(y) + 3 * d);
    });
  }
  if (s.heat && block >= 38) {
    const { values, layer } = s.heat;
    g.textBaseline = "bottom", g.textAlign = "right";
    each((mb, x, y) => Number.isNaN(values[mb]) || text(short(values[mb], layer.digits), X(x) + B - 3 * d, Y(y) + B - 3 * d));
  }

  const outline = (mb: number, w: number) => {
    if (mb < 0) return;
    const x = X(mb % mbW * 16), y = Y(Math.floor(mb / mbW) * 16);
    g.lineWidth = (w + 2) * d, g.strokeStyle = "rgba(0,0,0,.7)";
    g.strokeRect(x, y, B, B);
    g.lineWidth = w * d, g.strokeStyle = "#fff";
    g.strokeRect(x, y, B, B);
  };
  outline(s.pin, 2);
  if (s.hover !== s.pin) outline(s.hover, 1);
}

function line(g: CanvasRenderingContext2D, x: number, y: number, dx: number, dy: number) {
  g.moveTo(x, y);
  g.lineTo(x + dx, y + dy);
}

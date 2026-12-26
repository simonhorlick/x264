import type { Samples } from "./pic.ts";
import { Planes } from "./recon.ts";

/** Random access to a file, so that a large clip need not be held in memory. */
export interface ByteSource {
  size: number;
  read(offset: number, length: number): Uint8Array;
}
export const inMemory = (data: Uint8Array): ByteSource => ({ size: data.length, read: (o, n) => data.subarray(o, o + n) });

/** Reduces a plane to `depth` bits with x264's error diffusion (dither_plane in filters/video/depth.c). */
function dither(src: Samples, from: number, depth: number, w: number, h: number): Samples {
  const out = new Uint16Array(w * h), errors = new Int16Array(w + 1), low = 16 - depth, half = 1 << (low + 1), max = (1 << depth) - 1;
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0, err = 0; x < w; x++, i++) {
      const s = src[i] << (16 - from);
      err = err * 2 + errors[x] + errors[x + 1];
      const d = Math.max(0, Math.min(max, (s * 4 + err + half) >> (low + 2)));
      out[i] = d, errors[x] = err = s - (d << low);
    }
  }
  return out;
}

export interface Layout {
  start: number;
  length: number;
  stride: number;
}

/** The source clip, for comparing against. 4:2:0 y4m only. */
export class Y4m {
  readonly width: number;
  readonly height: number;
  readonly count: number;
  /** Bits per sample. */
  readonly depth: number;
  /** Frames per second, 25 if the file does not say. */
  readonly fps: number;
  readonly interlaced: boolean;
  /** Length of the file's header, and where the samples of the first frame are. */
  private readonly head: number;
  private readonly start: number;
  private readonly stride: number;
  private readonly src: ByteSource;

  constructor(data: Uint8Array | ByteSource) {
    this.src = data instanceof Uint8Array ? inMemory(data) : data;
    const top = this.src.read(0, Math.min(this.src.size, 4096)), end = top.indexOf(10);
    const head = new TextDecoder().decode(top.subarray(0, Math.max(0, end)));
    if (!head.startsWith("YUV4MPEG2 ")) throw new Error("not a y4m file");
    const tag = (c: string) => head.split(" ").slice(1).find((t) => t[0] === c)?.slice(1);
    const csp = tag("C") ?? "420";
    const kind = /^420(?:jpeg|mpeg2|paldv|p(\d+))?$/.exec(csp);
    this.depth = Number(kind?.[1] ?? 8);
    if (!kind || this.depth < 8 || this.depth > 16) throw new Error(`y4m colour space ${csp} is not 4:2:0`);
    this.width = Number(tag("W")), this.height = Number(tag("H"));
    if (!(this.width > 0 && this.height > 0)) throw new Error("y4m header has no frame size");
    const [num, den] = (tag("F") ?? "").split(":").map(Number);
    this.fps = num > 0 && den > 0 ? num / den : 25;
    this.interlaced = /^[tbm]/.test(tag("I") ?? "p");
    this.head = end + 1;
    this.start = top.indexOf(10, this.head) + 1;
    const cw = (this.width + 1) >> 1, ch = (this.height + 1) >> 1;
    this.stride = this.start - this.head + (this.width * this.height + 2 * cw * ch) * (this.depth > 8 ? 2 : 1);
    // Frame headers may carry parameters, but nothing writes them, so all are as long as the first.
    this.count = Math.floor((this.src.size - this.head) / this.stride);
  }

  /** Length of the file up to the end of its first `frames` frames. */
  length(frames: number): number {
    return this.head + Math.min(frames, this.count) * this.stride;
  }

  /** Where the samples of the first frame are in the file, how many bytes a frame has, and how far apart frames are. */
  get layout(): Layout {
    return { start: this.start, length: this.stride - this.start + this.head, stride: this.stride };
  }

  /**
   * A frame as x264 encodes it at `depth` bits: converted to them, and padded to whole macroblocks by
   * repeating its last row and column. `bytes` are its samples, if they were read already.
   */
  frame(i: number, depth: number, bytes?: Uint8Array): Planes | null {
    if (i < 0 || i >= this.count) return null;
    const p = new Planes((this.width + 15) & ~15, (this.height + 15) & ~15, depth);
    const cw = (this.width + 1) >> 1, ch = (this.height + 1) >> 1;
    const raw = bytes ?? this.src.read(this.start + i * this.stride, this.layout.length);
    // Words must be aligned, which the copy is.
    const data = this.depth > 8 ? new Uint16Array(raw.slice().buffer) : raw;
    let o = 0;
    const plane = (dst: Samples, stride: number, w: number, h: number) => {
      let from: Samples = data.subarray(o, o + w * h);
      if (this.depth > depth) from = dither(from, this.depth, depth, w, h);
      else if (this.depth < depth) from = Uint16Array.from(from, (v) => v << (depth - this.depth));
      for (let y = 0; y < dst.length / stride; y++) {
        const src = Math.min(y, h - 1) * w;
        dst.set(from.subarray(src, src + w), y * stride);
        dst.fill(from[src + w - 1], y * stride + w, (y + 1) * stride);
      }
      o += w * h;
    };
    plane(p.y, p.w, this.width, this.height);
    plane(p.u, p.w / 2, cw, ch);
    plane(p.v, p.w / 2, cw, ch);
    return p;
  }
}

/** Squared error of one macroblock, luma and chroma. */
export function mbSsd(a: Planes, b: Planes, mb: number): [number, number] {
  const w = a.w, mbW = w >> 4, mx = mb % mbW, my = (mb / mbW) | 0;
  let luma = 0, chroma = 0;
  for (let y = 0; y < 16; y++) {
    for (let i = (my * 16 + y) * w + mx * 16, e = i + 16; i < e; i++) luma += (a.y[i] - b.y[i]) ** 2;
  }
  for (let y = 0; y < 8; y++) {
    for (let i = (my * 8 + y) * (w / 2) + mx * 8, e = i + 8; i < e; i++) chroma += (a.u[i] - b.u[i]) ** 2 + (a.v[i] - b.v[i]) ** 2;
  }
  return [luma, chroma];
}

/** Peak signal to noise ratio from a sum of squared errors over `n` samples of `depth` bits. */
export const psnr = (ssd: number, n: number, depth: number) => ssd ? 10 * Math.log10(((1 << depth) - 1) ** 2 * n / ssd) : Infinity;

/** Mean over frames. As x264 has it, one without any error counts as 100 dB. */
export const meanPsnr = (frames: number[]) => frames.reduce((s, v) => s + Math.min(100, v), 0) / frames.length;

/** What to multiply a squared error by to have it in steps of 8 bits, so that it means the same at any depth. */
export const errorScale = (depth: number) => 1 / 4 ** (depth - 8);

interface Visible {
  width: number;
  height: number;
  crop: number[];
}
/** Squared error over the visible part of each plane. */
export function planeSsd(a: Planes, b: Planes, sps: Visible): [luma: number, cb: number, cr: number] {
  const plane = (p: Samples, q: Samples, stride: number, x0: number, y0: number, w: number, h: number) => {
    let s = 0;
    for (let y = y0; y < y0 + h; y++) for (let i = y * stride + x0, e = i + w; i < e; i++) s += (p[i] - q[i]) ** 2;
    return s;
  };
  const x = sps.crop[0], y = sps.crop[2], w = sps.width, h = sps.height;
  const chroma = (p: Samples, q: Samples) => plane(p, q, a.w / 2, x, y, w / 2, h / 2);
  return [plane(a.y, b.y, a.w, x * 2, y * 2, w, h), chroma(a.u, b.u), chroma(a.v, b.v)];
}
/** The same with both chroma planes together. */
export function frameSsd(a: Planes, b: Planes, sps: Visible): [luma: number, chroma: number] {
  const [y, u, v] = planeSsd(a, b, sps);
  return [y, u + v];
}

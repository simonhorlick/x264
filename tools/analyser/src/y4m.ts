import { Planes } from "./recon.ts";

/** Random access to a file, so that a large clip need not be held in memory. */
export interface ByteSource {
  size: number;
  read(offset: number, length: number): Uint8Array;
}

/** The source clip, for comparing against. 8-bit 4:2:0 y4m only. */
export class Y4m {
  readonly width: number;
  readonly height: number;
  readonly count: number;
  /** Frames per second, 25 if the file does not say. */
  readonly fps: number;
  readonly interlaced: boolean;
  /** Length of the file's header, and where the samples of the first frame are. */
  private readonly head: number;
  private readonly start: number;
  private readonly stride: number;
  private readonly src: ByteSource;

  constructor(data: Uint8Array | ByteSource) {
    this.src = data instanceof Uint8Array ? { size: data.length, read: (o, n) => data.subarray(o, o + n) } : data;
    const top = this.src.read(0, Math.min(this.src.size, 4096)), end = top.indexOf(10);
    const head = new TextDecoder().decode(top.subarray(0, Math.max(0, end)));
    if (!head.startsWith("YUV4MPEG2 ")) throw new Error("not a y4m file");
    const tag = (c: string) => head.split(" ").slice(1).find((t) => t[0] === c)?.slice(1);
    const csp = tag("C") ?? "420";
    if (!/^420(jpeg|mpeg2|paldv)?$/.test(csp)) throw new Error(`y4m colour space ${csp} is not 8-bit 4:2:0`);
    this.width = Number(tag("W")), this.height = Number(tag("H"));
    if (!(this.width > 0 && this.height > 0)) throw new Error("y4m header has no frame size");
    const [num, den] = (tag("F") ?? "").split(":").map(Number);
    this.fps = num > 0 && den > 0 ? num / den : 25;
    this.interlaced = /^[tbm]/.test(tag("I") ?? "p");
    this.head = end + 1;
    this.start = top.indexOf(10, this.head) + 1;
    const cw = (this.width + 1) >> 1, ch = (this.height + 1) >> 1;
    this.stride = this.start - this.head + this.width * this.height + 2 * cw * ch;
    // Frame headers may carry parameters, but nothing writes them, so all are as long as the first.
    this.count = Math.floor((this.src.size - this.head) / this.stride);
  }

  /** Length of the file up to the end of its first `frames` frames. */
  length(frames: number): number {
    return this.head + Math.min(frames, this.count) * this.stride;
  }

  /** A frame padded to whole macroblocks by repeating its last row and column, as x264 pads its input. */
  frame(i: number): Planes | null {
    if (i < 0 || i >= this.count) return null;
    const p = new Planes((this.width + 15) & ~15, (this.height + 15) & ~15);
    const cw = (this.width + 1) >> 1, ch = (this.height + 1) >> 1;
    const data = this.src.read(this.start + i * this.stride, this.width * this.height + 2 * cw * ch);
    let o = 0;
    const plane = (dst: Uint8Array, stride: number, w: number, h: number) => {
      for (let y = 0; y < dst.length / stride; y++) {
        const src = o + Math.min(y, h - 1) * w;
        dst.set(data.subarray(src, src + w), y * stride);
        dst.fill(data[src + w - 1], y * stride + w, (y + 1) * stride);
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

/** Peak signal to noise ratio from a sum of squared errors over `n` samples. */
export const psnr = (ssd: number, n: number) => ssd ? 10 * Math.log10(255 * 255 * n / ssd) : Infinity;

/** Squared error over the visible part of a picture: luma, and both chroma planes. */
export function frameSsd(a: Planes, b: Planes, sps: { width: number; height: number; crop: number[] }): [number, number] {
  const out: [number, number] = [0, 0];
  const plane = (p: Uint8Array, q: Uint8Array, stride: number, x0: number, y0: number, w: number, h: number) => {
    let s = 0;
    for (let y = y0; y < y0 + h; y++) for (let i = y * stride + x0, e = i + w; i < e; i++) s += (p[i] - q[i]) ** 2;
    return s;
  };
  const x = sps.crop[0], y = sps.crop[2], w = sps.width, h = sps.height;
  out[0] = plane(a.y, b.y, a.w, x * 2, y * 2, w, h);
  for (const [p, q] of [[a.u, b.u], [a.v, b.v]]) out[1] += plane(p, q, a.w / 2, x, y, w / 2, h / 2);
  return out;
}

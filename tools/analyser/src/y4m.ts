import { Planes } from "./recon.ts";

/** The source clip, for comparing against. 8-bit 4:2:0 y4m only. */
export class Y4m {
  readonly width: number;
  readonly height: number;
  readonly count: number;
  private readonly start: number;
  private readonly stride: number;

  constructor(readonly data: Uint8Array) {
    const end = data.indexOf(10);
    const head = new TextDecoder().decode(data.subarray(0, Math.max(0, Math.min(end, 1024))));
    if (!head.startsWith("YUV4MPEG2 ")) throw new Error("not a y4m file");
    const tag = (c: string) => head.split(" ").slice(1).find((t) => t[0] === c)?.slice(1);
    const csp = tag("C") ?? "420";
    if (!/^420(jpeg|mpeg2|paldv)?$/.test(csp)) throw new Error(`y4m colour space ${csp} is not 8-bit 4:2:0`);
    this.width = Number(tag("W")), this.height = Number(tag("H"));
    if (!(this.width > 0 && this.height > 0)) throw new Error("y4m header has no frame size");
    this.start = data.indexOf(10, end + 1) + 1;
    const cw = (this.width + 1) >> 1, ch = (this.height + 1) >> 1;
    this.stride = this.start - end - 1 + this.width * this.height + 2 * cw * ch;
    // Frame headers may carry parameters, but nothing writes them, so all are as long as the first.
    this.count = Math.floor((data.length - end - 1) / this.stride);
  }

  /** A frame padded to whole macroblocks by repeating its last row and column, as x264 pads its input. */
  frame(i: number): Planes | null {
    if (i < 0 || i >= this.count) return null;
    const p = new Planes((this.width + 15) & ~15, (this.height + 15) & ~15);
    let o = this.start + i * this.stride;
    const plane = (dst: Uint8Array, stride: number, w: number, h: number) => {
      for (let y = 0; y < dst.length / stride; y++) {
        const src = o + Math.min(y, h - 1) * w;
        dst.set(this.data.subarray(src, src + w), y * stride);
        dst.fill(this.data[src + w - 1], y * stride + w, (y + 1) * stride);
      }
      o += w * h;
    };
    plane(p.y, p.w, this.width, this.height);
    plane(p.u, p.w / 2, (this.width + 1) >> 1, (this.height + 1) >> 1);
    plane(p.v, p.w / 2, (this.width + 1) >> 1, (this.height + 1) >> 1);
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

// One stream and what is attached to it. Runs in a worker, or on the page if workers are not allowed.
import { compareSignatures, signature } from "../src/diff.ts";
import type { FrameDiff } from "../src/diff.ts";
import type { X264Info } from "../src/params.ts";
import { toMp4 } from "../src/mp4.ts";
import { COEF_PER_MB, Pic, SyntaxElement } from "../src/pic.ts";
import { Planes, Reconstructor } from "../src/recon.ts";
import type { WeightTable } from "../src/slice.ts";
import { Overhead, Stream } from "../src/stream.ts";
import { FrameSummary, summarise } from "../src/summary.ts";
import { LookMb, MbAnalysis, Trace, TraceFrame } from "../src/trace.ts";
import { ByteSource, errorScale, frameSsd, Layout, mbSsd, psnr, Y4m } from "../src/y4m.ts";
import { Layer, traceLayers } from "./layers.ts";

export interface PicHead {
  id: number;
  display: number;
  type: string;
  bytes: number;
  poc: number;
  frameNum: number;
  idr: boolean;
  ref: boolean;
}

/** What is known of a stream from its headers. */
export interface StreamIndex {
  size: number;
  width: number;
  height: number;
  mbW: number;
  mbH: number;
  crop: [number, number, number, number];
  bitDepth: number;
  fps: [number, number] | null;
  profile: number;
  level: number;
  cabac: boolean;
  refs: number;
  x264: X264Info | null;
  /** In coding order. */
  pics: PicHead[];
  /** Picture ids in display order. */
  order: number[];
}

/** One frame's worth of the background pass over the stream. */
export interface ScanItem {
  id: number;
  summary: FrameSummary | null;
  sig: Uint32Array | null;
  error: string | null;
}

export interface SliceView {
  type: number;
  firstMb: number;
  bits: number;
  qp: number;
  lists: [number[], number[]];
  weights: WeightTable | null;
  directSpatial: boolean;
  deblockIdc: number;
  alphaOffset: number;
  betaOffset: number;
}

export interface TraceView {
  frame: TraceFrame;
  layers: { layer: Layer; values: Float32Array }[];
}

/** Everything needed to show a frame except its samples. */
export interface FrameView {
  id: number;
  head: PicHead;
  pic: Pic;
  slices: SliceView[];
  overhead: Overhead | null;
  summary: FrameSummary | null;
  sig: Uint32Array | null;
  trace: TraceView | null;
  /** Why parsing stopped short; the macroblocks before that point are still good. */
  error: string | null;
}

export interface PixelView {
  id: number;
  out: Planes;
  pred: Planes | null;
  pre: Planes | null;
  /** These two come later, see `against`. */
  source: Planes | null;
  /** Mean squared luma error per macroblock against the source, in steps of 8 bits. */
  mse: Float32Array | null;
}
export interface SourceIndex {
  count: number;
  fps: number;
  layout: Layout;
}
export type Against = Pick<PixelView, "source" | "mse">;

export interface MbView {
  id: number;
  mb: number;
  elements: SyntaxElement[];
  coef: Int16Array | Int32Array;
  look: LookMb | null;
  analysis: MbAnalysis | null;
  /** x264's own size estimate in bits. */
  estimate: number | null;
}

/** Per-frame figures of a trace, for charting. */
export interface TraceIndex {
  options: string;
  /** In coding order. */
  frames: { qpRc: number; qpNoVbv: number | null; fill: number | null; cost: number | null; intra: number | null; planned: number | null }[];
}

export interface Events {
  scan: ScanItem[];
  scanned: null;
  progress: { id: number; done: number; total: number };
  quality: { id: number; luma: number; chroma: number }[];
}
export type Emit = <K extends keyof Events>(type: K, data: Events[K]) => void;

/** A file left on the server, which sends parts of it. */
export interface Remote {
  /** Absolute, as a worker made from a blob has no address of its own. */
  url: string;
  size: number;
  /** Where the server sends how each frame compares with it, as reading the whole of it takes long over a network. */
  quality?: string;
  /** Where the server has it as a video that can be played. */
  playable?: string;
}

export interface Ops {
  open: (data: Blob | Uint8Array) => StreamIndex;
  scan: (withSignatures: boolean) => null;
  frame: (id: number, withSignature: boolean) => FrameView;
  /** Null when a later call made this one pointless. */
  pixels: (id: number) => PixelView | null;
  /** The source of the picture asked for last, from its samples if the file is on a server. Null if there is none, or another picture is wanted by now. */
  against: (id: number, bytes?: Uint8Array) => Against | null;
  reference: (id: number) => Planes | null;
  mb: (id: number, mb: number) => MbView;
  trace: (data: Blob | Uint8Array) => TraceIndex;
  source: (data: Blob | Uint8Array | Remote) => SourceIndex;
  /** The stream as an MP4 file, to be played by the browser. */
  playable: (fps: [number, number]) => Uint8Array;
}
export type OpName = keyof Ops;

/** Let queued messages in. */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));
const BATCH_MS = 40;

const bytesOf = async (d: Blob | Uint8Array) => {
  if (d instanceof Uint8Array) return d;
  if (d.size > 0x7fffffff) throw new Error("files over 2 GB are too large to load");
  return new Uint8Array(await d.arrayBuffer());
};

interface SyncRequest {
  responseType: string;
  readonly status: number;
  readonly response: ArrayBuffer;
  open(method: string, url: string, async: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(): void;
}

/** Read a file piecewise where the platform can do it synchronously, which only workers can. */
async function sourceOf(d: Blob | Uint8Array | Remote): Promise<Uint8Array | ByteSource> {
  const { FileReaderSync: Sync, XMLHttpRequest: Xhr } = globalThis as {
    FileReaderSync?: new () => { readAsArrayBuffer(b: Blob): ArrayBuffer };
    XMLHttpRequest?: new () => SyncRequest;
  };
  if (d instanceof Uint8Array) return d;
  if (!(d instanceof Blob)) {
    const { url, size } = d;
    if (!Sync || !Xhr) return await bytesOf(await (await fetch(url)).blob());
    return {
      size,
      read(o, n) {
        const x = new Xhr(), end = Math.min(o + n, size);
        x.open("GET", url, false);
        x.responseType = "arraybuffer";
        x.setRequestHeader("range", `bytes=${o}-${end - 1}`);
        x.send();
        if (x.status !== 206 || x.response.byteLength !== end - o) throw new Error("the server no longer sends the source");
        return new Uint8Array(x.response);
      },
    };
  }
  if (!Sync) return await bytesOf(d);
  const reader = new Sync();
  return { size: d.size, read: (o, n) => new Uint8Array(reader.readAsArrayBuffer(d.slice(o, o + n))) };
}

const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);

export class Engine {
  private stream!: Stream;
  private recon!: Reconstructor;
  private traceData: Trace | null = null;
  private y4m: Y4m | null = null;
  private scanToken = 0;
  private qualityToken = 0;
  private pixelToken = 0;
  /** Settled when nobody is waiting for a picture. */
  private showing: Promise<unknown> = Promise.resolve();
  private wanted = -1;
  /** The source, if it is on a server. */
  private remote: Remote | null = null;
  private scanning: Promise<void> = Promise.resolve();
  /** Syntax elements and coefficients of the blocks last looked at. */
  private detail: { id: number; chunk: number; elements: Map<number, SyntaxElement[]>; coef: Int16Array | Int32Array } | null = null;

  constructor(private readonly emit: Emit) {}

  async open(data: Blob | Uint8Array): Promise<StreamIndex> {
    const s = this.stream = new Stream(await bytesOf(data)), sps = s.sps;
    if (!sps) throw new Error("no sequence parameter set found: is this a raw Annex B H.264 stream?");
    if (!s.pics.length) throw new Error("the stream holds no pictures");
    this.recon = new Reconstructor(s);
    return {
      size: s.data.length, width: sps.width, height: sps.height, mbW: sps.mbW, mbH: sps.mbH, crop: sps.crop, bitDepth: sps.bitDepth, fps: sps.fps ?? null,
      profile: sps.profile, level: sps.level, cabac: s.pics[0].slices[0].pps.cabac, refs: sps.numRefFrames, x264: s.x264,
      pics: s.pics.map((p) => this.head(p.id)), order: s.order,
    };
  }

  private head(id: number): PicHead {
    const { display, type, bytes, poc, frameNum, idr, ref } = this.stream.pics[id];
    return { id, display, type, bytes, poc, frameNum, idr, ref };
  }

  private readonly displayOf = (id: number) => this.stream.pics[id].display;

  /** Go through the whole stream in the background. A second call replaces the first. */
  scan(withSignatures: boolean): null {
    const token = ++this.scanToken;
    this.scanning = this.runScan(token, withSignatures);
    return null;
  }

  private async runScan(token: number, withSignatures: boolean) {
    let batch: ScanItem[] = [], t0 = performance.now();
    for (let id = 0; id < this.stream.pics.length; id++) {
      const { pic: _, ...item } = this.parse(id, withSignatures);
      batch.push({ id, summary: item.summary, sig: item.sig, error: item.error });
      if (performance.now() - t0 > BATCH_MS) {
        this.emit("scan", batch);
        batch = [];
        await this.idle();
        if (token !== this.scanToken) return;
        t0 = performance.now();
      }
    }
    if (batch.length) this.emit("scan", batch);
    this.emit("scanned", null);
    if (!this.y4m || this.remote?.quality) this.warm(token);
  }

  /** Let queued messages in, and whoever waits for a picture go first. */
  private async idle() {
    await breathe();
    for (let s; s !== this.showing;) await (s = this.showing);
  }

  /** Reconstruct pictures that others refer to while there is nothing else to do, so that going to any frame is quick. */
  private async warm(token: number) {
    let room = this.recon.room >> 1;
    for (const p of this.stream.pics) {
      if (!p.ref) continue;
      await this.idle();
      if (token !== this.scanToken || !room--) return;
      try {
        this.recon.picture(p.id);
      } catch {
        return;
      }
    }
  }

  private parse(id: number, withSignature: boolean) {
    try {
      const dec = this.stream.decode(id, { coefs: withSignature });
      const sig = withSignature ? signature(dec, this.displayOf) : null;
      dec.pic.coef = null;
      return { pic: dec.pic, overhead: dec.overhead, summary: summarise(dec), sig, error: null };
    } catch (e) {
      const partial = (e as { partial?: Pic }).partial, sps = this.stream.pics[id].sps;
      if (partial) partial.coef = null;
      return { pic: partial ?? new Pic(id, sps.mbW, sps.mbH), overhead: null, summary: null, sig: null, error: messageOf(e) };
    }
  }

  frame(id: number, withSignature: boolean): FrameView {
    const p = this.parse(id, withSignature), tf = this.traceData?.frames[id];
    return {
      id, head: this.head(id), ...p,
      slices: this.stream.pics[id].slices.map(({ hdr: h, lists }) => ({
        type: h.type, firstMb: h.firstMb, bits: h.bits, qp: h.qp, lists, weights: h.weights, directSpatial: h.directSpatial,
        deblockIdc: h.deblockIdc, alphaOffset: h.alphaOffset, betaOffset: h.betaOffset,
      })),
      trace: tf ? { frame: { ...tf, layers: [] }, layers: traceLayers(this.traceData!, tf, p.pic) } : null,
    };
  }

  pixels(id: number): Promise<PixelView | null> {
    this.wanted = id;
    const p = this.show(id);
    this.showing = p.catch(() => {});
    return p;
  }

  private async show(id: number): Promise<PixelView | null> {
    const token = ++this.pixelToken, chain = this.recon.plan(id);
    let t0 = performance.now();
    for (let i = 0; i < chain.length - 1; i++) {
      this.recon.picture(chain[i]);
      if (performance.now() - t0 > BATCH_MS) {
        this.emit("progress", { id, done: i + 1, total: chain.length });
        await breathe();
        if (token !== this.pixelToken) return null;
        t0 = performance.now();
      }
    }
    return { id, ...this.recon.detail(id), source: null, mse: null };
  }

  async against(id: number, bytes?: Uint8Array): Promise<Against | null> {
    await this.showing;
    const y = this.y4m, display = this.displayOf(id), depth = this.stream.sps!.bitDepth;
    if (!y || id !== this.wanted || display >= y.count) return null;
    const source = y.frame(display, depth, bytes)!, out = this.recon.picture(id), scale = errorScale(depth) / 256;
    return { source, mse: Float32Array.from({ length: source.w * source.h >> 8 }, (_, mb) => mbSsd(out, source, mb)[0] * scale) };
  }

  /** A decoded picture alone, for showing what a vector points at. Null if it is not ready. */
  reference(id: number): Planes | null {
    return id >= 0 && this.recon.plan(id).length === 1 ? this.recon.picture(id) : null;
  }

  playable(fps: [number, number]): Uint8Array {
    return toMp4(this.stream, fps);
  }

  mb(id: number, mb: number): MbView {
    const info = this.stream.pics[id], n = info.sps.mbW * info.sps.mbH;
    // Recording a whole expensive frame would take hundreds of megabytes, so do a part at a time.
    const step = Math.ceil(n / Math.ceil(info.bytes / 40000)), chunk = Math.floor(mb / step);
    if (this.detail?.id !== id || this.detail.chunk !== chunk) {
      const want = new Set(Array.from({ length: step }, (_, i) => chunk * step + i));
      let pic: Pic;
      try {
        pic = this.stream.decode(id, { detail: want, coefs: true }).pic;
      } catch (e) {
        pic = (e as { partial?: Pic }).partial ?? new Pic(id, info.sps.mbW, info.sps.mbH);
      }
      this.detail = { id, chunk, elements: pic.detail ?? new Map(), coef: pic.coef ?? new Int16Array(n * COEF_PER_MB) };
      pic.coef = pic.detail = null;
    }
    const t = this.traceData, tf = t?.frames[id];
    return {
      id, mb, elements: this.detail.elements.get(mb) ?? [], coef: this.detail.coef.slice(mb * COEF_PER_MB, (mb + 1) * COEF_PER_MB),
      look: tf ? t!.lookMb(tf, mb) : null, analysis: tf ? t!.analysisMb(tf, mb) : null, estimate: tf ? t!.mbBits(tf, mb) : null,
    };
  }

  async trace(data: Blob | Uint8Array): Promise<TraceIndex> {
    const t = new Trace(await sourceOf(data), this.stream.sps!.bitDepth), pics = this.stream.pics;
    if (t.frames.length !== pics.length) throw new Error(`the trace has ${t.frames.length} frames, the stream ${pics.length}`);
    const bad = t.frames.findIndex((f, i) => f.size !== pics[i].bytes || f.poc !== pics[i].poc);
    if (bad >= 0) throw new Error(`the trace is of another encode: frame ${pics[bad].display} has a different size or position`);
    this.traceData = t;
    return {
      options: t.options,
      frames: t.frames.map(({ rate: r, look: l, qpAvgRc }) => ({
        qpRc: qpAvgRc, qpNoVbv: r?.vbv ? r.qpNoVbv : null, fill: r?.vbv && r.bufferSize ? r.bufferAfter / r.bufferSize * 100 : null,
        cost: l && l.cost >= 0 ? l.cost : null, intra: l && l.costIntra >= 0 ? l.costIntra : null, planned: r?.sizePlanned || null,
      })),
    };
  }

  async source(data: Blob | Uint8Array | Remote): Promise<SourceIndex> {
    const y = new Y4m(await sourceOf(data)), sps = this.stream.sps!;
    if (y.width !== sps.width || y.height !== sps.height) {
      throw new Error(`the source is ${y.width}x${y.height}, the stream ${sps.width}x${sps.height}`);
    }
    this.y4m = y;
    this.remote = "url" in data ? data : null;
    const token = ++this.qualityToken, from = this.remote?.quality;
    if (from) {
      this.receive(from, token).then((ok) => {
        if (!ok) this.measure(y, token);
      });
    } else this.measure(y, token);
    return { count: y.count, fps: y.fps, layout: y.layout };
  }

  /** Take what the server measured, a line at a time. False if it cannot. */
  private async receive(url: string, token: number): Promise<boolean> {
    const r = await fetch(url).catch(() => null), lines = r?.ok && r.body?.pipeThrough(new TextDecoderStream()).getReader();
    if (!lines) return false;
    for (let rest = "";;) {
      // If the connection breaks, what is missing stays unknown.
      const { done, value } = await lines.read().catch(() => ({ done: true, value: undefined }));
      if (token !== this.qualityToken) return lines.cancel(), true;
      if (done) return true;
      const l = (rest + value).split("\n");
      rest = l.pop()!;
      for (const x of l) this.emit("quality", (JSON.parse(x) as [number, number | null, number | null][]).map(([id, a, b]) => ({ id, luma: a ?? Infinity, chroma: b ?? Infinity })));
    }
  }

  /** Compare every frame with the source, once the scan is out of the way. */
  private async measure(y: Y4m, token: number) {
    await this.scanning;
    const sps = this.stream.sps!, n = sps.width * sps.height;
    for (const p of this.stream.pics) {
      await this.idle();
      if (token !== this.qualityToken) return;
      try {
        const src = y.frame(p.display, sps.bitDepth);
        if (!src) continue;
        const [luma, chroma] = frameSsd(this.recon.picture(p.id), src, sps);
        this.emit("quality", [{ id: p.id, luma: psnr(luma, n, sps.bitDepth), chroma: psnr(chroma, n / 2, sps.bitDepth) }]);
      } catch {
        // The scan already reported the frame as broken, or opening it will tell that the source is gone.
      }
    }
  }
}

export interface Request {
  id: number;
  op: OpName;
  args: unknown[];
}
export type Reply = { id: number; result: unknown } | { id: number; error: string } | { event: keyof Events; data: unknown };

/** Answer requests with an engine. `send` delivers replies and events. */
export function serve(send: (r: Reply) => void): (r: Request) => Promise<void> {
  const engine = new Engine((event, data) => send({ event, data }));
  return async ({ id, op, args }) => {
    try {
      const f = engine[op] as unknown as (...a: unknown[]) => unknown;
      send({ id, result: await f.apply(engine, args) });
    } catch (e) {
      send({ id, error: messageOf(e) });
    }
  };
}

export type { FrameDiff };
export { compareSignatures };

import { B_8x8, B_L0_L0, B_BI_BI, CLASS_NAMES, I_16x16, I_4x4, I_8x8, I_PCM, P_8x8, P_L0, Pic } from "./pic.ts";
import { qpOffset } from "./params.ts";
import { ByteSource, inMemory } from "./y4m.ts";

const FRAME_SIZE = 28, MB_SIZE = 168, LOOK_SIZE = 20, LOOK_MB_SIZE = 24, ANALYSIS_SIZE = 124, LAYER_NAME = 32;
const X264_TYPES = ["auto", "IDR", "I", "P", "Bref", "B", "keyframe"];
const ZIG2RAS = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15];

export interface TraceFrame {
  /** Display order. */
  frame: number;
  /** Coding order. */
  coded: number;
  poc: number;
  sliceType: string;
  refIdc: number;
  idr: boolean;
  /** Bytes, all NAL units of the frame. */
  size: number;
  qpAvg: number;
  /** Mean QP chosen by ratecontrol, before per-macroblock offsets. */
  qpAvgRc: number;
  /** Where the frame's chunks are in the file. */
  start: number;
  end: number;
  /** Offset of the first macroblock record from `start`, as are the other offsets. */
  mbOffset: number;
  look: TraceLookahead | null;
  /** Offset of the first analysis record, 0 if there are none. */
  analysisOffset: number;
  rate: TraceRate | null;
  slicetype: TraceSlicetype | null;
  /** Layers filled in by x264_trace_value; NaN where a macroblock has no value. */
  layers: { name: string; offset: number }[];
}

/** What x264's ratecontrol worked with. Buffer figures are bits, and 0 without VBV. */
export interface TraceRate {
  /** CRF or ABR; otherwise constant QP or the second pass. */
  abr: boolean;
  twoPass: boolean;
  vbv: boolean;
  /** QP the frame started at. */
  qp: number;
  /** QP it would have had without VBV. */
  qpNoVbv: number;
  /** CRF asked for, or 0. */
  rateFactor: number;
  /** CRF that came out. */
  crfAvg: number;
  /** Complexity averaged over recent frames, which qcomp works on. */
  blurredComplexity: number;
  /** The same after qcomp. */
  rceq: number;
  satd: number;
  bufferSize: number;
  bufferRate: number;
  bufferBefore: number;
  bufferAfter: number;
  sizePlanned: number;
  sizeMaximum: number;
  sizeEstimated: number;
}

/** How x264 decided the type of a frame. */
export interface TraceSlicetype {
  type: string;
  /** Type asked for with a qpfile or forced by the keyframe interval, or "auto". */
  forced: string;
  /** Frames since the last keyframe, costs and bias of the scenecut test, if it was run on this frame. */
  scenecut: { intraCost: number; interCost: number; bias: number; gopSize: number } | null;
  /** Not allowed to be a scenecut, as the frames on both sides of it are alike: a flash at most. */
  scenecutRuledOut: boolean;
  /** Number of B-frames before this one. */
  bframes: number;
  /** Costs compared by --b-adapt 1 to make this a P or a B-frame. */
  adapt: { p: number; b: number } | null;
  /** Types the lookahead expected of the coming frames, and this frame's place among them. */
  plan: string;
  planPos: number;
  /** Lookahead cost predicted from i frames back and j forward at [i * n + j], -1 if never computed. */
  costs: Int32Array;
  n: number;
}

export const COST_NAMES = ["skip", "direct", "L0 16x16", "L1 16x16", "Bi 16x16", "16x8", "8x16", "8x8", "I16x16", "I8x8", "I4x4", "PCM"];

/** The costs a macroblock's mode was chosen on. */
export interface MbAnalysis {
  /** Cost of a bit, in SATD and in SSD. */
  lambda: number;
  lambda2: number;
  /** SATD costs in the order of COST_NAMES, -1 where not tried. Null if skipped before comparing any. */
  satd: Int32Array | null;
  /** Rate-distortion costs, null if the preset did not get that far. */
  rd: Int32Array | null;
  /** Inter cost that intra modes had to beat in each round, or -1. */
  bestInter: [number, number];
  /** Intra refresh coded it inter first and took the result as the source of an intra macroblock, to hide the refresh. */
  masked: boolean;
  /** Error against the source before deblocking, luma and chroma. */
  ssd: [number, number];
}

/** What x264's lookahead knew about a frame. */
export interface TraceLookahead {
  /** Frames back to the list 0 reference the lookahead used; 0 for intra. */
  distL0: number;
  /** Frames forward to the list 1 reference; 0 unless a B-frame. */
  distL1: number;
  /** Lookahead cost of the frame coded intra, or -1. */
  costIntra: number;
  /** Lookahead cost with those references, or -1. */
  cost: number;
  /** Per-macroblock lowres costs are valid. */
  hasCosts: boolean;
  /** The MB-tree offset applied; otherwise the AQ offset alone did. */
  keptAsRef: boolean;
  mbOffset: number;
}

export interface LookMb {
  /** QP offset from adaptive quantization alone. */
  aq: number;
  /** QP offset from adaptive quantization and MB-tree. */
  total: number;
  /** The offset x264 applied to this macroblock. */
  applied: number;
  intraCost: number;
  interCost: number;
  /** Lists the lowres search used: 0 intra, 1 list 0, 2 list 1, 3 both. */
  lists: number;
  /** Cost that later frames are estimated to inherit from this macroblock, 0 without MB-tree. */
  propagate: number;
  /** Intra cost as MB-tree sees it, scaled by adaptive quantization. */
  scaledIntra: number;
  /** Lowres vectors to the list 0 and list 1 reference, quarter pels at half size. */
  mv: [number, number][];
}

/** Up to `max` characters, or a zero before that. */
function text(v: DataView, o: number, max: number): string {
  const s = new Uint8Array(v.buffer, v.byteOffset + o, max), end = s.indexOf(0);
  return new TextDecoder().decode(end < 0 ? s : s.subarray(0, end));
}

/**
 * Reader for the sidecar written by x264 --dump-trace. x264 counts QPs from 0 at any depth where the
 * stream counts them from -qpOffset, and does not say which depth it is, so it has to be given.
 * QPs come out on the scale of the stream; costs and errors stay in units of the samples.
 * A long clip's trace takes gigabytes, so only what there is once per frame is read at the start.
 */
export class Trace {
  readonly mbW: number;
  readonly mbH: number;
  readonly options: string;
  /** Frames in coding order. */
  readonly frames: TraceFrame[] = [];
  private readonly src: ByteSource;
  private readonly qpOff: number;
  /** The frame last looked at. */
  private held: { f: TraceFrame; v: DataView } | null = null;

  constructor(data: Uint8Array | ByteSource, readonly bitDepth: number) {
    const src = this.src = data instanceof Uint8Array ? inMemory(data) : data, off = this.qpOff = qpOffset(bitDepth);
    let part: Uint8Array = new Uint8Array(0), from = 0;
    /** The `n` bytes at `o`, reading some more as the next chunk is often a small one. */
    const at = (o: number, n: number) => {
      if (o < from || o + n > from + part.length) part = src.read(from = o, Math.min(src.size - o, Math.max(n, 8192)));
      if (o + n > from + part.length) throw new Error("the trace is cut short");
      return new DataView(part.buffer, part.byteOffset + o - from, n);
    };
    const top = at(0, 20);
    if (text(top, 0, 7) !== "X264TRC") throw new Error("not an x264 trace file");
    if (top.getUint8(7) !== 2) throw new Error(`trace version ${top.getUint8(7)} is not supported`);
    this.mbW = top.getUint32(8, true);
    this.mbH = top.getUint32(12, true);
    const optLen = top.getUint32(16, true);
    this.options = text(at(20, optLen), 0, optLen);
    let p = 20 + optLen;
    while (p + 8 <= src.size) {
      const h = at(p, 8), tag = text(h, 0, 4), size = h.getUint32(4, true), body = p + 8;
      if (body + size > src.size) throw new Error("the trace is cut short");
      const fixed = { FRAM: FRAME_SIZE, LOOK: LOOK_SIZE, RATE: size, SLTY: size, USER: LAYER_NAME }[tag] ?? 0, v = at(body, fixed);
      const int = (o: number) => v.getInt32(o, true), float = (o: number) => v.getFloat32(o, true), byte = (o: number) => v.getUint8(o);
      if (tag === "FRAM") {
        this.frames.push({
          frame: int(0),
          coded: int(4),
          poc: int(8),
          sliceType: String.fromCharCode(byte(12)),
          refIdc: byte(13),
          idr: !!byte(14),
          size: int(16),
          qpAvg: float(20) - off,
          qpAvgRc: float(24) - off,
          start: p,
          end: p,
          mbOffset: 8 + FRAME_SIZE,
          look: null,
          analysisOffset: 0,
          rate: null,
          slicetype: null,
          layers: [],
        });
      }
      const f = this.frames[this.frames.length - 1];
      if (f) {
        const offset = body - f.start;
        f.end = body + size;
        if (tag === "LOOK") {
          f.look = {
            distL0: v.getInt16(4, true),
            distL1: v.getInt16(6, true),
            costIntra: int(8),
            cost: int(12),
            hasCosts: !!byte(16),
            keptAsRef: !!byte(17),
            mbOffset: offset + LOOK_SIZE,
          };
        } else if (tag === "ANLS") f.analysisOffset = offset;
        else if (tag === "RATE") {
          f.rate = {
            abr: !!byte(4), twoPass: !!byte(5), vbv: !!byte(6), qp: float(8) - off, qpNoVbv: float(12) - off,
            rateFactor: float(16), crfAvg: float(20), blurredComplexity: float(24), rceq: float(28), satd: int(32),
            bufferSize: float(36), bufferRate: float(40), bufferBefore: float(44), bufferAfter: float(48),
            sizePlanned: float(52), sizeMaximum: float(56), sizeEstimated: float(60),
          };
        } else if (tag === "SLTY") {
          const n = int(116), plan = text(v, 52, 64);
          const p = Number(v.getBigInt64(32, true)), b = Number(v.getBigInt64(40, true));
          f.slicetype = {
            type: X264_TYPES[byte(4)] ?? "?", forced: X264_TYPES[byte(5)] ?? "?",
            scenecut: byte(6) ? { intraCost: int(8), interCost: int(12), bias: float(16), gopSize: int(20) } : null,
            scenecutRuledOut: !!byte(7), bframes: int(24), adapt: p || b ? { p, b } : null, plan, planPos: int(48),
            costs: Int32Array.from({ length: n * n }, (_, i) => int(120 + i * 4)), n,
          };
        } else if (tag === "USER") f.layers.push({ name: text(v, 0, LAYER_NAME), offset: offset + LAYER_NAME });
      }
      p = body + size;
    }
  }

  /** The records of a frame, whose offsets count from its start. */
  private of(f: TraceFrame): DataView {
    if (this.held?.f !== f) {
      const d = this.src.read(f.start, f.end - f.start);
      this.held = { f, v: new DataView(d.buffer, d.byteOffset, d.length) };
    }
    return this.held.v;
  }

  /** What x264_trace_value was given for each macroblock. */
  layerValues(f: TraceFrame, layer: TraceFrame["layers"][number]): Float32Array {
    const v = this.of(f);
    return Float32Array.from({ length: this.mbW * this.mbH }, (_, i) => v.getFloat32(layer.offset + i * 4, true));
  }

  /** The costs a macroblock was decided on, or null if the trace has none for the frame. */
  analysisMb(f: TraceFrame, mb: number): MbAnalysis | null {
    if (!f.analysisOffset) return null;
    const v = this.of(f), o = f.analysisOffset + mb * ANALYSIS_SIZE, stages = v.getUint8(o);
    const int = (i: number) => v.getInt32(o + i, true);
    const row = (r: number) => stages >> r & 1 ? Int32Array.from({ length: 12 }, (_, i) => int(12 + r * 48 + i * 4)) : null;
    return {
      masked: !!v.getUint8(o + 1), lambda: int(4), lambda2: int(8) / 256, satd: row(0), rd: row(1),
      bestInter: [int(108), int(112)], ssd: [int(116), int(120)],
    };
  }

  /** Lookahead data for one macroblock, or null if the trace has none for the frame. */
  lookMb(f: TraceFrame, mb: number): LookMb | null {
    const l = f.look;
    if (!l) return null;
    const o = l.mbOffset + mb * LOOK_MB_SIZE, v = this.of(f);
    const aq = v.getFloat32(o, true), total = v.getFloat32(o + 4, true), inter = v.getUint16(o + 10, true);
    const intraCost = v.getUint16(o + 8, true);
    return {
      aq, total, applied: l.keptAsRef ? total : aq, intraCost, interCost: inter & 0x3fff, lists: inter >> 14,
      propagate: v.getUint16(o + 12, true), scaledIntra: intraCost * v.getUint16(o + 14, true) / 256,
      mv: [[v.getInt16(o + 16, true), v.getInt16(o + 18, true)], [v.getInt16(o + 20, true), v.getInt16(o + 22, true)]],
    };
  }

  /** x264's own size estimate for a macroblock, in bits. */
  mbBits(f: TraceFrame, mb: number): number {
    return this.of(f).getInt32(f.mbOffset + mb * MB_SIZE + 164, true);
  }

  /**
   * Compare the encoder's record of a frame against what was parsed from the
   * stream. Returns one line per disagreement, up to `limit`.
   */
  compare(f: TraceFrame, pic: Pic, limit = 20): string[] {
    const v = this.of(f), d = new Uint8Array(v.buffer, v.byteOffset, v.byteLength), out: string[] = [];
    const bad = (mb: number, what: string, got: unknown, want: unknown) => {
      if (out.length < limit) out.push(`mb ${mb} (${mb % pic.mbW},${(mb / pic.mbW) | 0}) ${what}: stream ${got}, encoder ${want}`);
    };
    if (pic.mbW !== this.mbW || pic.mbH !== this.mbH) return ["frame dimensions differ"];
    for (let mb = 0; mb < pic.n; mb++) {
      const o = f.mbOffset + mb * MB_SIZE;
      const cls = pic.cls[mb], type = d[o];
      if (cls !== type) {
        bad(mb, "type", CLASS_NAMES[cls] ?? cls, CLASS_NAMES[type] ?? type);
        continue;
      }
      if ((cls === P_L0 || (cls >= B_L0_L0 && cls <= B_BI_BI)) && pic.part[mb] !== d[o + 1]) bad(mb, "partition", pic.part[mb], d[o + 1]);
      if (cls === P_8x8 || cls === B_8x8) {
        for (let i = 0; i < 4; i++) if (pic.sub[mb * 4 + i] !== d[o + 2 + i]) bad(mb, `sub-partition ${i}`, pic.sub[mb * 4 + i], d[o + 2 + i]);
      }
      if (pic.qp[mb] !== d[o + 6] - this.qpOff) bad(mb, "qp", pic.qp[mb], d[o + 6] - this.qpOff);
      if (pic.cbp[mb] !== d[o + 7]) bad(mb, "cbp", pic.cbp[mb], d[o + 7]);
      if ((cls === I_8x8 || (pic.cbp[mb] & 15)) && cls !== I_PCM && pic.t8[mb] !== d[o + 8]) bad(mb, "transform8x8", pic.t8[mb], d[o + 8]);
      if (cls === I_16x16 && pic.i16Mode[mb] !== d[o + 9]) bad(mb, "intra16x16 mode", pic.i16Mode[mb], d[o + 9]);
      if (cls <= I_16x16 && pic.chromaMode[mb] !== d[o + 10]) bad(mb, "chroma mode", pic.chromaMode[mb], d[o + 10]);
      if (cls === I_4x4 || cls === I_8x8) {
        for (let i = 0; i < 16; i++) {
          const got = pic.ipred[mb * 16 + ZIG2RAS[i]], want = v.getInt8(o + 12 + i);
          if (got !== want) bad(mb, `intra mode ${i}`, got, want);
        }
      }
      if (cls > I_PCM) {
        for (let l = 0; l < 2; l++) {
          for (let b = 0; b < 4; b++) {
            const got = pic.ref[mb * 8 + l * 4 + b], want = v.getInt8(o + 28 + l * 4 + b);
            if (got !== want) {
              bad(mb, `ref l${l}[${b}]`, got, want);
              continue;
            }
            if (got < 0) continue;
            for (let s = 0; s < 4; s++) {
              const i = b * 4 + s, m = mb * 64 + l * 32 + ZIG2RAS[i] * 2, t = o + 36 + (l * 16 + i) * 4;
              const tx = v.getInt16(t, true), ty = v.getInt16(t + 2, true);
              if (pic.mv[m] !== tx || pic.mv[m + 1] !== ty) bad(mb, `mv l${l}[${i}]`, `(${pic.mv[m]},${pic.mv[m + 1]})`, `(${tx},${ty})`);
            }
          }
        }
      }
    }
    return out;
  }
}

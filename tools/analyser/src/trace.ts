import { B_8x8, B_L0_L0, B_BI_BI, CLASS_NAMES, I_16x16, I_4x4, I_8x8, I_PCM, P_8x8, P_L0, Pic } from "./pic.ts";

const FRAME_SIZE = 28, MB_SIZE = 168, LOOK_SIZE = 20, LOOK_MB_SIZE = 12;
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
  /** Byte offset of the first macroblock record. */
  mbOffset: number;
  look: TraceLookahead | null;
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
}

/** Reader for the sidecar written by x264 --dump-trace. */
export class Trace {
  readonly mbW: number;
  readonly mbH: number;
  readonly options: string;
  /** Frames in coding order. */
  readonly frames: TraceFrame[] = [];
  private readonly v: DataView;

  constructor(readonly data: Uint8Array) {
    const v = this.v = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const magic = new TextDecoder().decode(data.subarray(0, 7));
    if (magic !== "X264TRC") throw new Error("not an x264 trace file");
    if (data[7] !== 1) throw new Error(`trace version ${data[7]} is not supported`);
    this.mbW = v.getUint32(8, true);
    this.mbH = v.getUint32(12, true);
    const optLen = v.getUint32(16, true);
    this.options = new TextDecoder().decode(data.subarray(20, 20 + optLen));
    let p = 20 + optLen;
    while (p + 8 <= data.length) {
      const tag = String.fromCharCode(data[p], data[p + 1], data[p + 2], data[p + 3]);
      const size = v.getUint32(p + 4, true);
      const body = p + 8;
      if (tag === "FRAM") {
        this.frames.push({
          frame: v.getInt32(body, true),
          coded: v.getInt32(body + 4, true),
          poc: v.getInt32(body + 8, true),
          sliceType: String.fromCharCode(data[body + 12]),
          refIdc: data[body + 13],
          idr: !!data[body + 14],
          size: v.getInt32(body + 16, true),
          qpAvg: v.getFloat32(body + 20, true),
          qpAvgRc: v.getFloat32(body + 24, true),
          mbOffset: body + FRAME_SIZE,
          look: null,
        });
      } else if (tag === "LOOK") {
        const f = this.frames[this.frames.length - 1];
        if (f && f.frame === v.getInt32(body, true)) {
          f.look = {
            distL0: v.getInt16(body + 4, true),
            distL1: v.getInt16(body + 6, true),
            costIntra: v.getInt32(body + 8, true),
            cost: v.getInt32(body + 12, true),
            hasCosts: !!data[body + 16],
            keptAsRef: !!data[body + 17],
            mbOffset: body + LOOK_SIZE,
          };
        }
      }
      p = body + size;
    }
  }

  /** Lookahead data for one macroblock, or null if the trace has none for the frame. */
  lookMb(f: TraceFrame, mb: number): LookMb | null {
    const l = f.look;
    if (!l) return null;
    const o = l.mbOffset + mb * LOOK_MB_SIZE, v = this.v;
    const aq = v.getFloat32(o, true), total = v.getFloat32(o + 4, true), inter = v.getUint16(o + 10, true);
    return { aq, total, applied: l.keptAsRef ? total : aq, intraCost: v.getUint16(o + 8, true), interCost: inter & 0x3fff, lists: inter >> 14 };
  }

  /** x264's own size estimate for a macroblock, in bits. */
  mbBits(f: TraceFrame, mb: number): number {
    return this.v.getInt32(f.mbOffset + mb * MB_SIZE + 164, true);
  }

  /**
   * Compare the encoder's record of a frame against what was parsed from the
   * stream. Returns one line per disagreement, up to `limit`.
   */
  compare(f: TraceFrame, pic: Pic, limit = 20): string[] {
    const d = this.data, v = this.v, out: string[] = [];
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
      if (pic.qp[mb] !== d[o + 6]) bad(mb, "qp", pic.qp[mb], d[o + 6]);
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

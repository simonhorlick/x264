import { BitReader } from "./bitreader.ts";
import { Cabac, CABAC_SEGMENT_OVERHEAD } from "./cabac.ts";
import { Pps, qpOffset, Sps } from "./params.ts";
import {
  B_8x8, B_DIRECT, B_L0_L0, B_SKIP, COEF_CHROMA_AC, COEF_CHROMA_DC, COEF_LUMA_DC, COEF_PER_MB, D_16x16, D_16x8,
  D_8x16, D_8x8, D_DIRECT_8x8, I_16x16, I_4x4, I_8x8, I_PCM, K, newSamples, P_8x8, P_L0, P_SKIP, Pic, SyntaxElement,
} from "./pic.ts";
import { SLICE_B, SLICE_I, SLICE_P, SliceHeader } from "./slice.ts";
import {
  ABS_LEVEL_OFFSET, LAST_OFFSET, LAST_OFFSET_8x8, SIG_OFFSET, SIG_OFFSET_8x8, VLC_COEFF0_TOKEN, VLC_COEFF_TOKEN,
  VLC_RUN_BEFORE, VLC_TOTAL_ZEROS, VLC_TOTAL_ZEROS_2x2_DC,
} from "./tables.ts";

/** 4x4 block index in coding order to raster position within the macroblock, and back. */
const ZIG2RAS = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15];
/** Ledger column per residual block category. */
const CAT_K = [K.LUMA_DC, K.LUMA_AC, K.LUMA_4x4, K.CHROMA_DC, K.CHROMA_AC, K.LUMA_8x8];

/** Prediction lists used by each partition of B macroblock types 1..21: 1 = L0, 2 = L1, 3 = both. */
const B_PRED = [[0], [1], [2], [3], [1, 1], [1, 1], [2, 2], [2, 2], [1, 2], [1, 2], [2, 1], [2, 1], [1, 3], [1, 3],
  [2, 3], [2, 3], [3, 1], [3, 1], [3, 2], [3, 2], [3, 3], [3, 3]];
/** x264 sub-partition code per sub_mb_type: (list - 1) * 4 + shape, shape 0 = 4x4, 1 = 8x4, 2 = 4x8, 3 = 8x8. */
const P_SUB = [3, 1, 2, 0];
const B_SUB = [D_DIRECT_8x8, 3, 7, 11, 1, 2, 5, 6, 9, 10, 0, 4, 8];

/** coded_block_pattern from its CAVLC code number, 4:2:0: [inter, intra]. */
const CBP_FROM_GOLOMB = (() => {
  const to = [
    [0, 2, 3, 7, 4, 8, 17, 13, 5, 18, 9, 14, 10, 15, 16, 11, 1, 32, 33, 36, 34, 37, 44, 40, 35, 45, 38, 41, 39, 42,
      43, 19, 6, 24, 25, 20, 26, 21, 46, 28, 27, 47, 22, 29, 23, 30, 31, 12],
    [3, 29, 30, 17, 31, 18, 37, 8, 32, 38, 19, 9, 20, 10, 11, 2, 16, 33, 34, 21, 35, 22, 39, 4, 36, 40, 23, 5, 24,
      6, 7, 1, 41, 42, 43, 25, 44, 26, 46, 12, 45, 47, 27, 13, 28, 14, 15, 0],
  ];
  return to.map((t) => {
    const inv = new Uint8Array(48);
    t.forEach((code, cbp) => inv[code] = cbp);
    return inv;
  });
})();

/** Lookup table for a prefix code: entry = symbol << 5 | length, indexed by the next `bits` bits. */
function vlcLut(pairs: ArrayLike<number>, from: number, count: number, bits: number, extra?: [number, number, number]) {
  const lut = new Uint16Array(1 << bits);
  const put = (sym: number, code: number, size: number) => {
    if (!size) return;
    const lo = code << (bits - size);
    lut.fill((sym << 5) | size, lo, lo + (1 << (bits - size)));
  };
  for (let i = 0; i < count; i++) put(i, pairs[(from + i) * 2], pairs[(from + i) * 2 + 1]);
  if (extra) put(extra[0], extra[1], extra[2]);
  return lut;
}
/** coeff_token: symbol = total_coeff * 4 + trailing_ones. Tables: nC 0-1, 2-3, 4-7, 8+, chroma DC. */
const LUT_TOKEN = [0, 1, 2, 3, 4].map((t) => {
  const pairs = new Uint8Array(17 * 4 * 2);
  pairs[0] = VLC_COEFF0_TOKEN[t * 2];
  pairs[1] = VLC_COEFF0_TOKEN[t * 2 + 1];
  pairs.set(VLC_COEFF_TOKEN.subarray(t * 128, t * 128 + 128), 8);
  return vlcLut(pairs, 0, 68, 16);
});
const LUT_ZEROS = Array.from({ length: 15 }, (_, i) => vlcLut(VLC_TOTAL_ZEROS, i * 16, 16, 9));
const LUT_ZEROS_DC = Array.from({ length: 3 }, (_, i) => vlcLut(VLC_TOTAL_ZEROS_2x2_DC, i * 4, 4, 3));
const LUT_RUN = Array.from({ length: 7 }, (_, i) => vlcLut(VLC_RUN_BEFORE, i * 16, 16, 11));

export interface SliceResult {
  mbCount: number;
  /** Bits of slice data, from the first macroblock to the stop bit. */
  dataBits: number;
  /** Bits charged to macroblocks. */
  mbBits: number;
  /** CABAC: bits of the final terminate bin and the arithmetic coder's flush. */
  terminationBits: number;
  /** dataBits minus everything accounted for. Zero when the parse is right. */
  residue: number;
  /** The parse ended exactly on the stop bit. */
  closed: boolean;
}

export interface SliceContext {
  pic: Pic;
  sliceIdx: number;
  sps: Sps;
  pps: Pps;
  hdr: SliceHeader;
  /** Picture ids behind each reference index. */
  lists: [number[], number[]];
  /** POC per reference index, for temporal direct. */
  pocs: [number[], number[]];
  poc: number;
  /** Co-located picture for direct prediction (list 1, index 0). */
  col: Pic | null;
  /** Macroblocks to record syntax elements for; null for none, "all" for every one. */
  detail: Set<number> | "all" | null;
  /** Keep coefficients, which reconstruction needs. */
  coefs: boolean;
}

/** Parses the slice data of one slice into `ctx.pic`. */
export class SliceData {
  private readonly pic: Pic;
  private readonly W: number;
  private readonly r: BitReader;
  private readonly c: Cabac | null;
  private readonly st: number;
  private readonly ctx: SliceContext;

  private mb = 0;
  private A = -1;
  private B = -1;
  private C = -1;
  private D = -1;
  private qp: number;
  /** Lowest QP, negated. */
  private readonly qpOff: number;
  private lastDqp = 0;
  private curCbf = 0;
  private curIntra = false;

  private lb = 0;
  /** Sum of everything charged to macroblocks, kept in double precision for the closure check. */
  private charged = 0;
  private last = 0;
  private lastBins = 0;
  private rec: SyntaxElement[] | null = null;
  /** Block the next recorded elements belong to, in words. */
  private at = "";

  /** Neighbour fetch results. */
  private nRef = 0;
  private nMvx = 0;
  private nMvy = 0;
  private pmx = 0;
  private pmy = 0;

  private readonly sigIdx = new Uint8Array(64);
  private readonly lev = new Int32Array(64);
  private readonly runs = new Uint8Array(16);

  constructor(ctx: SliceContext, r: BitReader, private readonly endBit: number) {
    this.ctx = ctx;
    this.pic = ctx.pic;
    this.W = ctx.pic.mbW;
    this.r = r;
    this.st = ctx.hdr.type;
    this.qp = ctx.hdr.qp;
    this.qpOff = qpOffset(ctx.sps.bitDepth);
    this.c = ctx.pps.cabac ? new Cabac() : null;
    if (ctx.pic.coef === null && (ctx.detail || ctx.coefs)) {
      const n = ctx.pic.n * COEF_PER_MB;
      ctx.pic.coef = ctx.sps.bitDepth > 8 ? new Int32Array(n) : new Int16Array(n);
    }
  }

  // ---- accounting ----------------------------------------------------------

  private now(): number {
    return this.c ? this.c.cost : this.r.pos;
  }

  /** Charge everything decoded since the last charge to a ledger column. */
  private charge(kind: number, name: string, value: number) {
    const n = this.now(), d = n - this.last;
    this.last = n;
    this.charged += d;
    this.pic.ledger[this.lb + kind] += d;
    if (this.rec) this.record(kind, -1, name, value, d);
  }

  private chargeRes(cat: number, elem: number, name: string, value: number) {
    const n = this.now(), d = n - this.last;
    this.last = n;
    this.charged += d;
    this.pic.ledger[this.lb + CAT_K[cat]] += d;
    this.pic.ledger[this.lb + elem] += d;
    if (this.rec) this.record(CAT_K[cat], elem, name, value, d);
  }

  private record(kind: number, elem: number, name: string, value: number, bits: number) {
    const bins = this.c ? this.c.bins - this.lastBins : 0;
    if (this.c) this.lastBins = this.c.bins;
    this.rec!.push({ kind, elem, name, at: this.at, value, bins, bits });
  }

  // ---- slice loop ----------------------------------------------------------

  run(): SliceResult {
    const { r, c, pic, ctx } = this;
    const total = pic.n;
    let mb = ctx.hdr.firstMb, count = 0, termination = 0;
    let start: number;
    if (c) {
      while (!r.aligned) r.bit();
      start = r.pos;
      c.initContexts(this.st === SLICE_I, ctx.hdr.cabacInitIdc, ctx.hdr.qp);
      c.start(r);
      for (;;) {
        if (mb >= total) throw new Error("slice runs past the end of the picture");
        this.begin(mb);
        const model0 = c.model;
        let skip = 0;
        if (this.st !== SLICE_I) {
          skip = c.decision((this.st === SLICE_P ? 11 : 24) + this.skipCtx());
          this.charge(K.SKIP, "mb_skip_flag", skip);
        }
        if (skip) this.skipMb();
        else this.macroblock();
        this.finish();
        count++;
        const end = c.terminate();
        if (end) {
          termination = c.cost - this.last + CABAC_SEGMENT_OVERHEAD;
          pic.model[mb] = (c.model - model0 - 7) / 256;
          break;
        }
        this.charge(K.END, "end_of_slice_flag", 0);
        pic.model[mb] = (c.model - model0) / 256;
        mb++;
      }
    } else {
      start = r.pos;
      this.last = start;
      let more = r.pos < this.endBit;
      while (more) {
        if (this.st !== SLICE_I) {
          const p0 = r.pos;
          const run = r.ue();
          const bits = r.pos - p0;
          more = r.pos < this.endBit;
          if (mb + run > total) throw new Error("mb_skip_run runs past the end of the picture");
          const share = bits / (run + (more ? 1 : 0));
          this.charged += bits;
          for (let i = 0; i < run; i++, mb++, count++) {
            this.begin(mb);
            pic.ledger[this.lb + K.SKIP] += share;
            if (this.rec) this.rec.push({ kind: K.SKIP, elem: -1, name: "mb_skip_run share", at: "", value: run, bins: 0, bits: share });
            this.skipMb();
            this.finish();
          }
          this.last = r.pos;
          if (!more) break;
          if (mb >= total) throw new Error("slice runs past the end of the picture");
          this.begin(mb);
          pic.ledger[this.lb + K.SKIP] += share;
          if (this.rec) this.rec.push({ kind: K.SKIP, elem: -1, name: "mb_skip_run share", at: "", value: run, bins: 0, bits: share });
        } else {
          if (mb >= total) throw new Error("slice runs past the end of the picture");
          this.begin(mb);
        }
        this.macroblock();
        this.finish();
        mb++, count++;
        more = r.pos < this.endBit;
      }
    }
    const dataBits = r.pos - start;
    const mbBits = this.charged;
    return {
      mbCount: count,
      dataBits,
      mbBits,
      terminationBits: termination,
      residue: dataBits - mbBits - termination,
      // The last bit the arithmetic decoder reads is the stop bit. x264 also sets the final
      // bit of that byte on some frames, so the last 1 in the RBSP can sit later in the byte.
      closed: c ? this.endsOnStopBit() : r.pos === this.endBit,
    };
  }

  private endsOnStopBit(): boolean {
    const p = this.r.pos - 1;
    return ((this.r.buf[p >> 3] >> (7 - (p & 7))) & 1) === 1 && p <= this.endBit && (p >> 3) === (this.endBit >> 3);
  }

  private begin(mb: number) {
    const W = this.W, s = this.pic.sliceId, id = this.ctx.sliceIdx;
    const x = mb % W, y = (mb / W) | 0;
    this.mb = mb;
    this.A = x > 0 && s[mb - 1] === id ? mb - 1 : -1;
    this.B = y > 0 && s[mb - W] === id ? mb - W : -1;
    this.C = y > 0 && x < W - 1 && s[mb - W + 1] === id ? mb - W + 1 : -1;
    this.D = y > 0 && x > 0 && s[mb - W - 1] === id ? mb - W - 1 : -1;
    s[mb] = id;
    this.lb = mb * K.N;
    this.curCbf = 0;
    const d = this.ctx.detail;
    this.rec = d && (d === "all" || d.has(mb)) ? [] : null;
    this.at = "";
    if (this.c) this.lastBins = this.c.bins;
  }

  /** Name a block for the record, from its position and size in 4x4 blocks. */
  private place(x: number, y: number, w: number, h: number) {
    if (this.rec) this.at = `${w * 4}x${h * 4} @${x * 4},${y * 4}`;
  }

  private finish() {
    const pic = this.pic, mb = this.mb, lists = this.ctx.lists;
    pic.cbf[mb] = this.curCbf;
    for (let l = 0; l < 2; l++) {
      for (let b = 0; b < 4; b++) {
        const ref = pic.ref[mb * 8 + l * 4 + b];
        pic.refPic[mb * 8 + l * 4 + b] = ref >= 0 ? (lists[l][ref] ?? -1) : -1;
      }
    }
    if (this.rec) (pic.detail ??= new Map()).set(mb, this.rec);
  }

  private skipCtx(): number {
    const cls = this.pic.cls, A = this.A, B = this.B;
    return (A >= 0 && cls[A] !== P_SKIP && cls[A] !== B_SKIP ? 1 : 0) + (B >= 0 && cls[B] !== P_SKIP && cls[B] !== B_SKIP ? 1 : 0);
  }

  private skipMb() {
    const pic = this.pic, mb = this.mb;
    pic.qp[mb] = this.qp;
    this.lastDqp = 0;
    this.curIntra = false;
    if (this.st === SLICE_P) {
      pic.cls[mb] = P_SKIP;
      pic.part[mb] = D_16x16;
      this.nb(0, -1, 0, 0);
      const ra = this.nRef, ax = this.nMvx, ay = this.nMvy;
      this.nb(0, 0, -1, 0);
      const rb = this.nRef, bx = this.nMvx, by = this.nMvy;
      let mx = 0, my = 0;
      if (!(ra === -2 || rb === -2 || (ra === 0 && ax === 0 && ay === 0) || (rb === 0 && bx === 0 && by === 0))) {
        this.predMv(0, 0, 0, 4, 0, 0, 0);
        mx = this.pmx, my = this.pmy;
      }
      this.fillRef(0, 0, 0, 4, 4, 0);
      this.fillMv(0, 0, 0, 4, 4, mx, my, 0, 0);
    } else {
      pic.cls[mb] = B_SKIP;
      pic.part[mb] = D_16x16;
      this.directPred(15);
    }
  }

  // ---- macroblock layer ------------------------------------------------------

  private macroblock() {
    const { pic, mb, c, r, st } = this;
    const pps = this.ctx.pps;
    let t = -1, it = -1;
    if (c) {
      if (st === SLICE_I) it = this.cabacMbTypeI(3, 1);
      else if (st === SLICE_P) {
        if (!c.decision(14)) t = !c.decision(15) ? 3 * c.decision(16) : 2 - c.decision(17);
        else it = this.cabacMbTypeI(17, 0);
      } else t = this.cabacMbTypeB();
      if (t >= 23) it = t - 23, t = -1;
    } else {
      t = r.ue();
      if (st === SLICE_I) it = t, t = -1;
      else if (st === SLICE_P && t >= 5) it = t - 5, t = -1;
      else if (st === SLICE_B && t >= 23) it = t - 23, t = -1;
    }
    this.charge(K.MB_TYPE, "mb_type", it >= 0 ? (st === SLICE_P ? it + 5 : st === SLICE_B ? it + 23 : it) : t);

    let cbp = 0, i16 = false, t8 = 0;
    this.curIntra = it >= 0;
    if (it === 25) return this.pcm();
    if (it >= 0) {
      if (it === 0) {
        if (pps.transform8x8) {
          t8 = this.readT8();
          this.charge(K.T8X8, "transform_size_8x8_flag", t8);
        }
        pic.cls[mb] = t8 ? I_8x8 : I_4x4;
        pic.t8[mb] = t8;
        this.intraModes(t8);
      } else {
        i16 = true;
        pic.cls[mb] = I_16x16;
        pic.i16Mode[mb] = (it - 1) & 3;
        cbp = ((((it - 1) >> 2) % 3) << 4) | (it >= 13 ? 15 : 0);
      }
      let cm: number;
      if (c) {
        const cls = pic.cls, A = this.A, B = this.B;
        const inc = (A >= 0 && cls[A] <= I_PCM && cls[A] !== I_PCM && pic.chromaMode[A] !== 0 ? 1 : 0) +
          (B >= 0 && cls[B] <= I_PCM && cls[B] !== I_PCM && pic.chromaMode[B] !== 0 ? 1 : 0);
        cm = !c.decision(64 + inc) ? 0 : !c.decision(67) ? 1 : !c.decision(67) ? 2 : 3;
      } else cm = r.ue();
      pic.chromaMode[mb] = cm;
      this.charge(K.INTRA_CHROMA, "intra_chroma_pred_mode", cm);
    } else this.interPred(t);

    this.at = "";
    if (!i16) {
      cbp = this.readCbp(it >= 0);
      this.charge(K.CBP, "coded_block_pattern", cbp);
      if ((cbp & 15) && pps.transform8x8 && it < 0 && this.t8Allowed()) {
        t8 = this.readT8();
        pic.t8[mb] = t8;
        this.charge(K.T8X8, "transform_size_8x8_flag", t8);
      }
    }
    pic.cbp[mb] = cbp;
    if (cbp || i16) {
      let dqp: number;
      if (c) {
        let ctx = this.lastDqp !== 0 ? 1 : 0, v = 0;
        while (c.decision(60 + ctx)) {
          ctx = 2 + (ctx >> 1);
          if (++v > 104) throw new Error("mb_qp_delta out of range");
        }
        dqp = v & 1 ? (v + 1) >> 1 : -(v >> 1);
      } else dqp = r.se();
      this.charge(K.QP_DELTA, "mb_qp_delta", dqp);
      this.lastDqp = dqp;
      this.qp = (this.qp + dqp + 52 + 2 * this.qpOff) % (52 + this.qpOff) - this.qpOff;
      pic.qp[mb] = this.qp;
      this.residual(i16, cbp, t8);
      this.at = "";
    } else {
      this.lastDqp = 0;
      pic.qp[mb] = this.qp;
    }
  }

  private cabacMbTypeI(base: number, intraSlice: number): number {
    const c = this.c!;
    if (intraSlice) {
      const cls = this.pic.cls, A = this.A, B = this.B;
      const inc = (A >= 0 && cls[A] !== I_4x4 && cls[A] !== I_8x8 ? 1 : 0) + (B >= 0 && cls[B] !== I_4x4 && cls[B] !== I_8x8 ? 1 : 0);
      if (!c.decision(base + inc)) return 0;
      base += 2;
    } else if (!c.decision(base)) return 0;
    if (c.terminate()) return 25;
    let t = 1 + 12 * c.decision(base + 1);
    if (c.decision(base + 2)) t += 4 + 4 * c.decision(base + 2 + intraSlice);
    t += 2 * c.decision(base + 3 + intraSlice);
    t += c.decision(base + 3 + 2 * intraSlice);
    return t;
  }

  private cabacMbTypeB(): number {
    const c = this.c!, cls = this.pic.cls, A = this.A, B = this.B;
    const inc = (A >= 0 && cls[A] !== B_SKIP && cls[A] !== B_DIRECT ? 1 : 0) + (B >= 0 && cls[B] !== B_SKIP && cls[B] !== B_DIRECT ? 1 : 0);
    if (!c.decision(27 + inc)) return 0;
    if (!c.decision(30)) return 1 + c.decision(32);
    let bits = c.decision(31) << 3;
    bits |= c.decision(32) << 2;
    bits |= c.decision(32) << 1;
    bits |= c.decision(32);
    if (bits < 8) return bits + 3;
    if (bits === 13) return 23 + this.cabacMbTypeI(32, 0);
    if (bits === 14) return 11;
    if (bits === 15) return 22;
    return ((bits << 1) | c.decision(32)) - 4;
  }

  private readT8(): number {
    if (!this.c) return this.r.bit();
    const t8 = this.pic.t8, A = this.A, B = this.B;
    return this.c.decision(399 + (A >= 0 && t8[A] ? 1 : 0) + (B >= 0 && t8[B] ? 1 : 0));
  }

  /** transform_size_8x8_flag may follow the CBP only when no partition is smaller than 8x8. */
  private t8Allowed(): boolean {
    const pic = this.pic, mb = this.mb, cls = pic.cls[mb];
    if (cls === B_DIRECT) return this.ctx.sps.direct8x8Inference;
    if (cls !== P_8x8 && cls !== B_8x8) return true;
    for (let i = 0; i < 4; i++) {
      const s = pic.sub[mb * 4 + i];
      if (s === D_DIRECT_8x8 ? !this.ctx.sps.direct8x8Inference : (s & 3) !== 3) return false;
    }
    return true;
  }

  private pcm() {
    const { pic, mb, r, c } = this;
    // With CABAC the arithmetic segment ended inside mb_type.
    const p0 = r.pos;
    while (!r.aligned) r.bit();
    const depth = this.ctx.sps.bitDepth, s = newSamples(384, depth);
    for (let i = 0; i < 384; i++) s[i] = r.bits(depth);
    (pic.pcm ??= new Map()).set(mb, s);
    pic.nz[mb] = 0xffff;
    if (c) {
      c.cost += CABAC_SEGMENT_OVERHEAD + (r.pos - p0);
      c.start(r);
    }
    this.charge(K.PCM, "pcm_samples", 384);
    pic.cls[mb] = I_PCM;
    // Where the standard has 0 for the loop filter, x264, ffmpeg and the reference decoder use the lowest QP.
    pic.qp[mb] = -this.qpOff;
    pic.cbp[mb] = 0x2f;
    this.curCbf = 0x7ffffff;
    pic.nnz.fill(16, mb * 24, mb * 24 + 24);
    this.lastDqp = 0;
  }

  // ---- intra -----------------------------------------------------------------

  private intraModes(t8: number) {
    const { pic, mb, c, r } = this;
    const n = t8 ? 4 : 16, base = mb * 16;
    for (let i = 0; i < n; i++) {
      const ras = t8 ? (i & 1) * 2 + (i >> 1) * 8 : ZIG2RAS[i];
      const x = ras & 3, y = ras >> 2;
      const pred = this.predIntraMode(x, y);
      let mode = pred;
      if (c) {
        if (!c.decision(68)) {
          const rem = c.decision(69) | (c.decision(69) << 1) | (c.decision(69) << 2);
          mode = rem < pred ? rem : rem + 1;
        }
      } else if (!r.bit()) {
        const rem = r.bits(3);
        mode = rem < pred ? rem : rem + 1;
      }
      pic.ipred[base + ras] = mode;
      if (t8) pic.ipred[base + ras + 1] = pic.ipred[base + ras + 4] = pic.ipred[base + ras + 5] = mode;
      this.place(x, y, t8 ? 2 : 1, t8 ? 2 : 1);
      this.charge(K.INTRA_MODE, t8 ? "intra8x8_pred_mode" : "intra4x4_pred_mode", mode);
    }
  }

  private predIntraMode(x: number, y: number): number {
    const pic = this.pic, cur = this.mb * 16, ci = this.ctx.pps.constrainedIntra;
    let a: number, b: number;
    if (x > 0) a = pic.ipred[cur + y * 4 + x - 1];
    else if (this.A < 0 || (ci && pic.cls[this.A] > I_PCM)) return 2;
    else a = pic.ipred[this.A * 16 + y * 4 + 3];
    if (y > 0) b = pic.ipred[cur + (y - 1) * 4 + x];
    else if (this.B < 0 || (ci && pic.cls[this.B] > I_PCM)) return 2;
    else b = pic.ipred[this.B * 16 + 12 + x];
    if (a < 0) a = 2;
    if (b < 0) b = 2;
    return a < b ? a : b;
  }

  // ---- CBP ---------------------------------------------------------------------

  private readCbp(intra: boolean): number {
    const c = this.c;
    if (!c) {
      const code = this.r.ue();
      if (code > 47) throw new Error("bad coded_block_pattern");
      return CBP_FROM_GOLOMB[intra ? 1 : 0][code];
    }
    const pic = this.pic, A = this.A, B = this.B;
    // A missing neighbour and I_PCM count as "all luma coded"; a skipped one has CBP 0.
    const ca = A < 0 ? 0x0f : pic.cls[A] === I_PCM ? 0x2f : pic.cbp[A];
    const cb = B < 0 ? 0x0f : pic.cls[B] === I_PCM ? 0x2f : pic.cbp[B];
    let cbp = c.decision(73 + (ca & 2 ? 0 : 1) + (cb & 4 ? 0 : 2));
    cbp |= c.decision(73 + (cbp & 1 ? 0 : 1) + (cb & 8 ? 0 : 2)) << 1;
    cbp |= c.decision(73 + (ca & 8 ? 0 : 1) + (cbp & 1 ? 0 : 2)) << 2;
    cbp |= c.decision(73 + (cbp & 4 ? 0 : 1) + (cbp & 2 ? 0 : 2)) << 3;
    const xa = ca >> 4, xb = cb >> 4;
    if (c.decision(77 + (xa ? 1 : 0) + (xb ? 2 : 0))) {
      cbp |= (1 + c.decision(81 + (xa === 2 ? 1 : 0) + (xb === 2 ? 2 : 0))) << 4;
    }
    return cbp;
  }

  // ---- inter prediction ----------------------------------------------------------

  private interPred(t: number) {
    const { pic, mb, st } = this;
    const nr = this.ctx.hdr.numRefIdx;
    if (st === SLICE_B && t === 0) {
      pic.cls[mb] = B_DIRECT;
      pic.part[mb] = D_16x16;
      this.directPred(15);
      return;
    }
    if ((st === SLICE_P && t >= 3) || (st === SLICE_B && t === 22)) return this.subMbPred(st === SLICE_P && t === 4);

    // One or two partitions.
    let shape: number, p0: number, p1: number;
    if (st === SLICE_P) {
      shape = t === 0 ? D_16x16 : t === 1 ? D_16x8 : D_8x16;
      p0 = p1 = 1;
      pic.cls[mb] = P_L0;
    } else {
      const pr = B_PRED[t];
      shape = t <= 3 ? D_16x16 : t & 1 ? D_8x16 : D_16x8;
      p0 = pr[0], p1 = pr[pr.length - 1];
      pic.cls[mb] = B_L0_L0 + (p0 - 1) * 3 + (p1 - 1);
    }
    pic.part[mb] = shape;
    const np = shape === D_16x16 ? 1 : 2;
    const w = shape === D_8x16 ? 2 : 4, h = shape === D_16x8 ? 2 : 4;
    for (let l = 0; l < 2; l++) {
      for (let i = 0; i < np; i++) {
        if (!((i ? p1 : p0) & (1 << l))) continue;
        const x = shape === D_8x16 ? i * 2 : 0, y = shape === D_16x8 ? i * 2 : 0;
        const ref = nr[l] > 1 ? this.readRef(l, x, y) : 0;
        this.place(x, y, w, h);
        if (nr[l] > 1) this.charge(K.REF_IDX, l ? "ref_idx_l1" : "ref_idx_l0", ref);
        this.fillRef(l, x, y, w, h, ref);
      }
    }
    const rule = shape === D_16x8 ? 1 : shape === D_8x16 ? 2 : 0;
    for (let l = 0; l < 2; l++) {
      for (let i = 0; i < np; i++) {
        if (!((i ? p1 : p0) & (1 << l))) continue;
        const x = shape === D_8x16 ? i * 2 : 0, y = shape === D_16x8 ? i * 2 : 0;
        this.motion(l, x, y, w, h, rule ? rule + i * 2 : 0);
      }
    }
  }

  private subMbPred(ref0: boolean) {
    const { pic, mb, st, c, r } = this;
    const nr = this.ctx.hdr.numRefIdx;
    pic.cls[mb] = st === SLICE_P ? P_8x8 : B_8x8;
    pic.part[mb] = D_8x8;
    let directMask = 0;
    for (let i = 0; i < 4; i++) {
      let s: number;
      if (st === SLICE_P) {
        s = c ? (c.decision(21) ? 0 : !c.decision(22) ? 1 : c.decision(23) ? 2 : 3) : r.ue();
        if (s > 3) throw new Error("bad sub_mb_type");
        pic.sub[mb * 4 + i] = P_SUB[s];
      } else {
        s = c ? this.cabacSubMbTypeB() : r.ue();
        if (s > 12) throw new Error("bad sub_mb_type");
        pic.sub[mb * 4 + i] = B_SUB[s];
        if (s === 0) directMask |= 1 << i;
      }
      this.place((i & 1) * 2, i & 2, 2, 2);
      this.charge(K.SUB_MB_TYPE, "sub_mb_type", s);
    }
    // Mark direct blocks before reference indices are read: their contexts exclude them.
    pic.direct[mb] = directMask;
    for (let l = 0; l < 2; l++) {
      for (let i = 0; i < 4; i++) {
        const s = pic.sub[mb * 4 + i];
        if (s === D_DIRECT_8x8 || !(((s >> 2) + 1) & (1 << l))) continue;
        const x = (i & 1) * 2, y = i & 2;
        const coded = nr[l] > 1 && !ref0;
        const ref = coded ? this.readRef(l, x, y) : 0;
        this.place(x, y, 2, 2);
        if (coded) this.charge(K.REF_IDX, l ? "ref_idx_l1" : "ref_idx_l0", ref);
        this.fillRef(l, x, y, 2, 2, ref);
      }
    }
    if (directMask) this.directPred(directMask);
    for (let l = 0; l < 2; l++) {
      for (let i = 0; i < 4; i++) {
        const s = pic.sub[mb * 4 + i];
        if (s === D_DIRECT_8x8 || !(((s >> 2) + 1) & (1 << l))) continue;
        const x = (i & 1) * 2, y = i & 2, shape = s & 3;
        const w = shape & 1 ? 2 : 1, h = shape === 3 || shape === 2 ? 2 : 1;
        for (let yy = 0; yy < 2; yy += h) {
          for (let xx = 0; xx < 2; xx += w) this.motion(l, x + xx, y + yy, w, h, 0);
        }
      }
    }
  }

  private cabacSubMbTypeB(): number {
    const c = this.c!;
    if (!c.decision(36)) return 0;
    if (!c.decision(37)) return 1 + c.decision(39);
    let t = 3;
    if (c.decision(38)) {
      if (c.decision(39)) return 11 + c.decision(39);
      t += 4;
    }
    t += 2 * c.decision(39);
    return t + c.decision(39);
  }

  private readRef(list: number, x: number, y: number): number {
    const c = this.c;
    const n = this.ctx.hdr.numRefIdx[list];
    if (!c) {
      const v = n === 2 ? 1 - this.r.bit() : this.r.ue();
      if (v >= n) throw new Error("ref_idx out of range");
      return v;
    }
    let inc = this.refCtx(list, x - 1, y) + 2 * this.refCtx(list, x, y - 1), ref = 0;
    while (c.decision(54 + inc)) {
      inc = (inc >> 2) + 4;
      if (++ref >= 32) throw new Error("ref_idx out of range");
    }
    return ref;
  }

  /** Context term for ref_idx: the neighbouring 8x8 block has a non-zero, non-direct reference index. */
  private refCtx(list: number, x: number, y: number): number {
    let mb = this.mb;
    if (x < 0) mb = this.A, x += 4;
    else if (y < 0) mb = this.B, y += 4;
    if (mb < 0) return 0;
    const b8 = (y >> 1) * 2 + (x >> 1);
    if ((this.pic.direct[mb] >> b8) & 1) return 0;
    return this.pic.ref[mb * 8 + list * 4 + b8] > 0 ? 1 : 0;
  }

  /** Read a vector difference for a partition, predict, and store the vector. */
  private motion(list: number, x: number, y: number, w: number, h: number, rule: number) {
    const { pic, c, r } = this;
    const ref = pic.ref[this.mb * 8 + list * 4 + (y >> 1) * 2 + (x >> 1)];
    this.predMv(list, x, y, w, ZIG2RAS[y * 4 + x], ref, rule);
    let dx: number, dy: number;
    if (c) {
      let ax = 0, ay = 0;
      for (let k = 0; k < 2; k++) {
        let mb = this.mb, nx = x, ny = y;
        if (k === 0) {
          if (--nx < 0) mb = this.A, nx += 4;
        } else if (--ny < 0) mb = this.B, ny += 4;
        if (mb < 0) continue;
        const o = mb * 64 + list * 32 + (ny * 4 + nx) * 2;
        ax += pic.mvd[o], ay += pic.mvd[o + 1];
      }
      dx = this.cabacMvd(40, ax);
      dy = this.cabacMvd(47, ay);
    } else {
      dx = r.se();
      dy = r.se();
    }
    this.place(x, y, w, h);
    this.charge(K.MVD, list ? "mvd_l1" : "mvd_l0", dx * 65536 + (dy & 0xffff));
    this.fillMv(list, x, y, w, h, this.pmx + dx, this.pmy + dy, dx, dy);
  }

  private cabacMvd(base: number, sum: number): number {
    const c = this.c!;
    if (!c.decision(base + (sum < 3 ? 0 : sum > 32 ? 2 : 1))) return 0;
    let m = 1, ctx = base + 3;
    while (m < 9 && c.decision(ctx)) {
      if (m < 4) ctx++;
      m++;
    }
    if (m >= 9) {
      let k = 3;
      while (c.bypass()) {
        m += 1 << k;
        if (++k > 24) throw new Error("mvd out of range");
      }
      while (k--) m += c.bypass() << k;
    }
    return c.bypass() ? -m : m;
  }

  private fillRef(list: number, x: number, y: number, w: number, h: number, ref: number) {
    const o = this.mb * 8 + list * 4;
    for (let yy = y >> 1; yy < (y + h) >> 1; yy++) {
      for (let xx = x >> 1; xx < (x + w) >> 1; xx++) this.pic.ref[o + yy * 2 + xx] = ref;
    }
  }

  private fillMv(list: number, x: number, y: number, w: number, h: number, mx: number, my: number, dx: number, dy: number) {
    const pic = this.pic, o = this.mb * 64 + list * 32;
    const ax = Math.min(127, Math.abs(dx)), ay = Math.min(127, Math.abs(dy));
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        const i = o + (yy * 4 + xx) * 2;
        pic.mv[i] = mx, pic.mv[i + 1] = my;
        pic.mvd[i] = ax, pic.mvd[i + 1] = ay;
        pic.mvdS[i] = dx, pic.mvdS[i + 1] = dy;
      }
    }
  }

  /**
   * Fetch the reference index and vector of the 4x4 block at (x, y), in 4x4
   * units relative to this macroblock. Sets nRef to -2 when the block is
   * unavailable: outside the slice, or later than `zig` in coding order.
   */
  private nb(list: number, x: number, y: number, zig: number) {
    let mb = this.mb;
    if (y < 0) {
      mb = x < 0 ? this.D : x >= 4 ? this.C : this.B;
      y += 4;
      x = (x + 4) & 3;
    } else if (x < 0) {
      mb = this.A;
      x += 4;
    } else if (x >= 4 || ZIG2RAS[y * 4 + x] >= zig) mb = -1;
    if (mb < 0) {
      this.nRef = -2;
      this.nMvx = this.nMvy = 0;
      return;
    }
    this.nRef = this.pic.ref[mb * 8 + list * 4 + (y >> 1) * 2 + (x >> 1)];
    const o = mb * 64 + list * 32 + (y * 4 + x) * 2;
    this.nMvx = this.pic.mv[o];
    this.nMvy = this.pic.mv[o + 1];
  }

  /**
   * Vector prediction for a partition at (x, y), w blocks wide. `zig` is the
   * coding-order index of its first 4x4 block. rule: 0 median, 1/3 the upper
   * and lower 16x8 partitions, 2/4 the left and right 8x16 partitions.
   * Result in pmx, pmy.
   */
  private predMv(list: number, x: number, y: number, w: number, zig: number, ref: number, rule: number) {
    this.nb(list, x - 1, y, zig);
    const ra = this.nRef, ax = this.nMvx, ay = this.nMvy;
    this.nb(list, x, y - 1, zig);
    const rb = this.nRef, bx = this.nMvx, by = this.nMvy;
    this.nb(list, x + w, y - 1, zig);
    if (this.nRef === -2) this.nb(list, x - 1, y - 1, zig);
    const rc = this.nRef, cx = this.nMvx, cy = this.nMvy;
    if ((rule === 1 && rb === ref) || (rule === 4 && rc === ref)) {
      if (rule === 1) this.pmx = bx, this.pmy = by;
      else this.pmx = cx, this.pmy = cy;
      return;
    }
    if ((rule === 3 || rule === 2) && ra === ref) {
      this.pmx = ax, this.pmy = ay;
      return;
    }
    const n = (ra === ref ? 1 : 0) + (rb === ref ? 1 : 0) + (rc === ref ? 1 : 0);
    if (n === 1) {
      if (ra === ref) this.pmx = ax, this.pmy = ay;
      else if (rb === ref) this.pmx = bx, this.pmy = by;
      else this.pmx = cx, this.pmy = cy;
    } else if (rb === -2 && rc === -2 && ra !== -2) {
      this.pmx = ax, this.pmy = ay;
    } else {
      this.pmx = ax + bx + cx - Math.min(ax, bx, cx) - Math.max(ax, bx, cx);
      this.pmy = ay + by + cy - Math.min(ay, by, cy) - Math.max(ay, by, cy);
    }
  }

  /** Derive references and vectors for the direct-predicted 8x8 blocks in `mask`. */
  private directPred(mask: number) {
    const { pic, mb, ctx } = this;
    pic.direct[mb] |= mask;
    const col = ctx.col;
    const inf = ctx.sps.direct8x8Inference;
    const colIntra = !col || col.cls[mb] <= I_PCM;
    if (ctx.hdr.directSpatial) {
      const refs = [0, 0], mvx = [0, 0], mvy = [0, 0];
      for (let l = 0; l < 2; l++) {
        this.nb(l, -1, 0, 0);
        let ref = this.nRef;
        this.nb(l, 0, -1, 0);
        ref = minPositive(ref, this.nRef);
        this.nb(l, 4, -1, 0);
        if (this.nRef === -2) this.nb(l, -1, -1, 0);
        refs[l] = minPositive(ref, this.nRef);
        if (refs[l] < 0) refs[l] = -1;
      }
      if (refs[0] < 0 && refs[1] < 0) refs[0] = refs[1] = 0;
      else {
        for (let l = 0; l < 2; l++) {
          if (refs[l] < 0) continue;
          this.predMv(l, 0, 0, 4, 0, refs[l], 0);
          mvx[l] = this.pmx, mvy[l] = this.pmy;
        }
      }
      for (let b8 = 0; b8 < 4; b8++) {
        if (!((mask >> b8) & 1)) continue;
        const x8 = (b8 & 1) * 2, y8 = b8 & 2;
        for (let l = 0; l < 2; l++) this.fillRef(l, x8, y8, 2, 2, refs[l]);
        for (let s = 0; s < (inf ? 1 : 4); s++) {
          const x = inf ? x8 : x8 + (s & 1), y = inf ? y8 : y8 + (s >> 1), n = inf ? 2 : 1;
          let colZero = false;
          if (!colIntra) {
            const cr = inf ? (b8 & 1) * 3 + (b8 >> 1) * 12 : y * 4 + x;
            const cl = col!.ref[mb * 8 + b8] >= 0 ? 0 : 1;
            const o = mb * 64 + cl * 32 + cr * 2;
            colZero = col!.ref[mb * 8 + cl * 4 + b8] === 0 && Math.abs(col!.mv[o]) <= 1 && Math.abs(col!.mv[o + 1]) <= 1;
          }
          for (let l = 0; l < 2; l++) {
            const zero = refs[l] < 0 || (refs[l] === 0 && colZero);
            this.fillMv(l, x, y, n, n, zero ? 0 : mvx[l], zero ? 0 : mvy[l], 0, 0);
          }
        }
      }
      return;
    }
    // Temporal.
    const { lists, pocs } = ctx;
    for (let b8 = 0; b8 < 4; b8++) {
      if (!((mask >> b8) & 1)) continue;
      const x8 = (b8 & 1) * 2, y8 = b8 & 2;
      this.fillRef(1, x8, y8, 2, 2, 0);
      if (colIntra) {
        this.fillRef(0, x8, y8, 2, 2, 0);
        this.fillMv(0, x8, y8, 2, 2, 0, 0, 0, 0);
        this.fillMv(1, x8, y8, 2, 2, 0, 0, 0, 0);
        continue;
      }
      const cl = col!.ref[mb * 8 + b8] >= 0 ? 0 : 1;
      let ref0 = lists[0].indexOf(col!.refPic[mb * 8 + cl * 4 + b8]);
      if (ref0 < 0) ref0 = 0;
      this.fillRef(0, x8, y8, 2, 2, ref0);
      const tb = clip(ctx.poc - pocs[0][ref0], -128, 127), td = clip(pocs[1][0] - pocs[0][ref0], -128, 127);
      const dsf = td === 0 ? 0 : clip((tb * Math.trunc((16384 + Math.abs(Math.trunc(td / 2))) / td) + 32) >> 6, -1024, 1023);
      for (let s = 0; s < (inf ? 1 : 4); s++) {
        const x = inf ? x8 : x8 + (s & 1), y = inf ? y8 : y8 + (s >> 1), n = inf ? 2 : 1;
        const cr = inf ? (b8 & 1) * 3 + (b8 >> 1) * 12 : y * 4 + x;
        const o = mb * 64 + cl * 32 + cr * 2;
        const cx = col!.mv[o], cy = col!.mv[o + 1];
        const mx = td === 0 ? cx : (dsf * cx + 128) >> 8, my = td === 0 ? cy : (dsf * cy + 128) >> 8;
        this.fillMv(0, x, y, n, n, mx, my, 0, 0);
        this.fillMv(1, x, y, n, n, td === 0 ? 0 : mx - cx, td === 0 ? 0 : my - cy, 0, 0);
      }
    }
  }

  // ---- residual ----------------------------------------------------------------

  private residual(i16: boolean, cbp: number, t8: number) {
    const { pic, mb, c } = this;
    const co = pic.coef ? mb * COEF_PER_MB : -1;
    const nz = mb * 24;
    if (i16) {
      this.at = "Y DC";
      const n = c ? this.resCabac(0, this.cbfNb(this.A, 24) + 2 * this.cbfNb(this.B, 24), 16, co < 0 ? -1 : co + COEF_LUMA_DC, 0)
        : this.resCavlc(0, this.lumaNc(0, 0), 16, co < 0 ? -1 : co + COEF_LUMA_DC, 0);
      if (n) this.curCbf |= 1 << 24;
    }
    for (let b8 = 0; b8 < 4; b8++) {
      if (!((cbp >> b8) & 1)) continue;
      const x8 = (b8 & 1) * 2, y8 = b8 & 2;
      if (t8 && c) {
        this.place(x8, y8, 2, 2);
        const n = this.resCabac(5, -1, 64, co < 0 ? -1 : co + b8 * 64, 0);
        const bits = 0x33 << (y8 * 4 + x8);
        this.curCbf |= bits;
        pic.nz[mb] |= bits;
        pic.nnz[nz + y8 * 4 + x8] = pic.nnz[nz + y8 * 4 + x8 + 1] = pic.nnz[nz + y8 * 4 + x8 + 4] = pic.nnz[nz + y8 * 4 + x8 + 5] = n;
        continue;
      }
      for (let s = 0; s < 4; s++) {
        const x = x8 + (s & 1), y = y8 + (s >> 1), ras = y * 4 + x;
        const cat = i16 ? 1 : t8 ? 5 : 2;
        let n: number;
        this.place(x, y, 1, 1);
        if (c) n = this.resCabac(cat, this.cbfLuma(x, y), i16 ? 15 : 16, co < 0 ? -1 : co + (b8 * 4 + s) * 16, i16 ? 1 : 0);
        else n = this.resCavlc(cat, this.lumaNc(x, y), i16 ? 15 : 16, co < 0 ? -1 : co + (b8 * 4 + s) * 16, i16 ? 1 : 0);
        pic.nnz[nz + ras] = n;
        if (n) {
          this.curCbf |= 1 << ras;
          pic.nz[mb] |= t8 ? 0x33 << (y8 * 4 + x8) : 1 << ras;
        }
      }
    }
    const cc = cbp >> 4;
    if (!cc) return;
    for (let p = 0; p < 2; p++) {
      this.at = p ? "Cr DC" : "Cb DC";
      const n = c ? this.resCabac(3, this.cbfNb(this.A, 25 + p) + 2 * this.cbfNb(this.B, 25 + p), 4, co < 0 ? -1 : co + COEF_CHROMA_DC + p * 4, 0)
        : this.resCavlc(3, -1, 4, co < 0 ? -1 : co + COEF_CHROMA_DC + p * 4, 0);
      if (n) this.curCbf |= 1 << (25 + p);
    }
    if (cc !== 2) return;
    for (let p = 0; p < 2; p++) {
      for (let s = 0; s < 4; s++) {
        const x = s & 1, y = s >> 1, bit = 16 + p * 4 + s;
        const dst = co < 0 ? -1 : co + COEF_CHROMA_AC + (p * 4 + s) * 16;
        let n: number;
        if (this.rec) this.at = `${p ? "Cr" : "Cb"} 4x4 @${x * 4},${y * 4}`;
        if (c) {
          const a = x ? (this.curCbf >> (bit - 1)) & 1 : this.cbfNb(this.A, bit + 1);
          const b = y ? (this.curCbf >> (bit - 2)) & 1 : this.cbfNb(this.B, bit + 2);
          n = this.resCabac(4, a + 2 * b, 15, dst, 1);
        } else {
          const A = this.A, B = this.B, o = 16 + p * 4;
          const na = x ? pic.nnz[nz + o + s - 1] : A >= 0 ? pic.nnz[A * 24 + o + s + 1] : -1;
          const nb = y ? pic.nnz[nz + o + s - 2] : B >= 0 ? pic.nnz[B * 24 + o + s + 2] : -1;
          n = this.resCavlc(4, na < 0 ? (nb < 0 ? 0 : nb) : nb < 0 ? na : (na + nb + 1) >> 1, 15, dst, 1);
        }
        pic.nnz[nz + 16 + p * 4 + s] = n;
        if (n) this.curCbf |= 1 << bit;
      }
    }
  }

  /** coded_block_flag of a block in a neighbouring macroblock, as the context derivation sees it. */
  private cbfNb(mb: number, bit: number): number {
    if (mb < 0) return this.curIntra ? 1 : 0;
    return (this.pic.cbf[mb] >> bit) & 1;
  }

  private cbfLuma(x: number, y: number): number {
    const a = x ? (this.curCbf >> (y * 4 + x - 1)) & 1 : this.cbfNb(this.A, y * 4 + 3);
    const b = y ? (this.curCbf >> (y * 4 + x - 4)) & 1 : this.cbfNb(this.B, 12 + x);
    return a + 2 * b;
  }

  /** CAVLC nC for a luma block. */
  private lumaNc(x: number, y: number): number {
    const nnz = this.pic.nnz, o = this.mb * 24;
    const na = x ? nnz[o + y * 4 + x - 1] : this.A >= 0 ? nnz[this.A * 24 + y * 4 + 3] : -1;
    const nb = y ? nnz[o + y * 4 + x - 4] : this.B >= 0 ? nnz[this.B * 24 + 12 + x] : -1;
    return na < 0 ? (nb < 0 ? 0 : nb) : nb < 0 ? na : (na + nb + 1) >> 1;
  }

  /** One CABAC residual block. cbfInc < 0 means the flag is inferred set. Returns the non-zero count. */
  private resCabac(cat: number, cbfInc: number, max: number, dst: number, first: number): number {
    const c = this.c!, pic = this.pic, lb = this.lb, catK = CAT_K[cat];
    if (cbfInc >= 0) {
      const f = c.decision(85 + cat * 4 + cbfInc);
      this.chargeRes(cat, K.E_CBF, "coded_block_flag", f);
      if (!f) return 0;
    }
    const idx = this.sigIdx, sigBase = SIG_OFFSET[cat], lastBase = LAST_OFFSET[cat], end = max - 1;
    let n = 0, i = 0, sigCost = 0, lastCost = 0, sigBins = 0;
    for (; i < end; i++) {
      const c0 = c.cost;
      const sig = c.decision(sigBase + (cat === 5 ? SIG_OFFSET_8x8[i] : cat === 3 ? (i < 2 ? i : 2) : i));
      sigCost += c.cost - c0;
      sigBins++;
      if (!sig) continue;
      idx[n++] = i;
      const c1 = c.cost;
      const last = c.decision(lastBase + (cat === 5 ? LAST_OFFSET_8x8[i] : cat === 3 ? (i < 2 ? i : 2) : i));
      lastCost += c.cost - c1;
      if (last) break;
    }
    if (i === end) idx[n++] = end;
    this.charged += sigCost + lastCost;
    pic.ledger[lb + catK] += sigCost + lastCost;
    pic.ledger[lb + K.E_SIG] += sigCost;
    pic.ledger[lb + K.E_LAST] += lastCost;
    this.last = c.cost;
    if (this.rec) {
      this.rec.push({ kind: catK, elem: K.E_SIG, name: "significant_coeff_flag", at: this.at, value: n, bins: sigBins, bits: sigCost });
      this.rec.push({ kind: catK, elem: K.E_LAST, name: "last_significant_coeff_flag", at: this.at, value: idx[n - 1], bins: c.bins - this.lastBins - sigBins, bits: lastCost });
      this.lastBins = c.bins;
    }
    const absBase = ABS_LEVEL_OFFSET[cat], gtMax = cat === 3 ? 3 : 4;
    let gt1 = 0, eq1 = 0, levelCost = 0, levelBins = 0;
    for (let k = n - 1; k >= 0; k--) {
      const c0 = c.cost, b0 = c.bins;
      let abs = 1;
      if (c.decision(absBase + (gt1 ? 0 : eq1 < 3 ? eq1 + 1 : 4))) {
        const ctx = absBase + 5 + (gt1 < gtMax ? gt1 : gtMax);
        abs = 2;
        while (abs < 15 && c.decision(ctx)) abs++;
        if (abs >= 15) {
          let j = 0;
          while (c.bypass()) {
            if (++j > 24) throw new Error("coefficient out of range");
          }
          let v = 1;
          while (j--) v = v * 2 + c.bypass();
          abs = v + 14;
        }
        gt1++;
      } else eq1++;
      levelCost += c.cost - c0;
      levelBins += c.bins - b0;
      const neg = c.bypass();
      if (dst >= 0) pic.coef![dst + first + idx[k]] = neg ? -abs : abs;
    }
    this.charged += levelCost + n;
    pic.ledger[lb + catK] += levelCost + n;
    pic.ledger[lb + K.E_LEVEL] += levelCost;
    pic.ledger[lb + K.E_SIGN] += n;
    this.last = c.cost;
    if (this.rec) {
      this.rec.push({ kind: catK, elem: K.E_LEVEL, name: "coeff_abs_level_minus1", at: this.at, value: n, bins: levelBins, bits: levelCost });
      this.rec.push({ kind: catK, elem: K.E_SIGN, name: "coeff_sign_flag", at: this.at, value: n, bins: n, bits: n });
      this.lastBins = c.bins;
    }
    return n;
  }

  /** One CAVLC residual block. Returns total_coeff. */
  private resCavlc(cat: number, nC: number, max: number, dst: number, first: number): number {
    const r = this.r, pic = this.pic;
    let e = LUT_TOKEN[nC < 0 ? 4 : nC < 2 ? 0 : nC < 4 ? 1 : nC < 8 ? 2 : 3][r.peek(16)];
    if (!e) throw new Error("bad coeff_token");
    r.pos += e & 31;
    const total = e >> 7, t1 = (e >> 5) & 3;
    this.chargeRes(cat, K.E_TOKEN, "coeff_token", total * 4 + t1);
    if (!total) return 0;
    const lev = this.lev;
    let suffixLength = total > 10 && t1 < 3 ? 1 : 0;
    for (let i = 0; i < t1; i++) lev[i] = r.bit() ? -1 : 1;
    if (t1) this.chargeRes(cat, K.E_SIGN, "trailing_ones_sign_flag", t1);
    for (let i = t1; i < total; i++) {
      let prefix = 0;
      while (!r.bit()) {
        if (++prefix > 32) throw new Error("bad level_prefix");
      }
      let code = Math.min(15, prefix) << suffixLength;
      const size = prefix === 14 && suffixLength === 0 ? 4 : prefix >= 15 ? prefix - 3 : suffixLength;
      if (size) code += r.bits(size);
      if (prefix >= 15 && suffixLength === 0) code += 15;
      if (prefix >= 16) code += (1 << (prefix - 3)) - 4096;
      if (i === t1 && t1 < 3) code += 2;
      const v = code & 1 ? (-code - 1) >> 1 : (code + 2) >> 1;
      lev[i] = v;
      if (suffixLength === 0) suffixLength = 1;
      if (Math.abs(v) > (3 << (suffixLength - 1)) && suffixLength < 6) suffixLength++;
    }
    if (total > t1) this.chargeRes(cat, K.E_LEVEL, "level_prefix / level_suffix", total - t1);
    let zeros = 0;
    if (total < max) {
      e = max === 4 ? LUT_ZEROS_DC[total - 1][r.peek(3)] : LUT_ZEROS[total - 1][r.peek(9)];
      if (!e) throw new Error("bad total_zeros");
      r.pos += e & 31;
      zeros = e >> 5;
      this.chargeRes(cat, K.E_ZEROS, "total_zeros", zeros);
    }
    const runs = this.runs;
    let left = zeros;
    for (let i = 0; i < total - 1; i++) {
      let run = 0;
      if (left > 0) {
        e = LUT_RUN[Math.min(left, 7) - 1][r.peek(11)];
        if (!e) throw new Error("bad run_before");
        r.pos += e & 31;
        run = e >> 5;
        left -= run;
      }
      runs[i] = run;
    }
    runs[total - 1] = left;
    if (zeros && total > 1) this.chargeRes(cat, K.E_RUN, "run_before", zeros);
    if (dst >= 0) {
      // A CAVLC 8x8 block arrives as four interleaved 4x4 blocks; de-interleaving is left to the consumer.
      let pos = -1;
      for (let i = total - 1; i >= 0; i--) {
        pos += runs[i] + 1;
        pic.coef![dst + first + pos] = lev[i];
      }
    }
    return total;
  }
}

function minPositive(a: number, b: number): number {
  return a >= 0 && b >= 0 ? Math.min(a, b) : Math.max(a, b);
}

function clip(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

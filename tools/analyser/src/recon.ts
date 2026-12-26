// Turns parsed pictures into samples: prediction, inverse transform, deblocking.
import { FLAT_SCALING, Pps, qpOffset, Sps, ZIGZAG_4x4, ZIGZAG_8x8 } from "./params.ts";
import { COEF_CHROMA_AC, COEF_CHROMA_DC, COEF_LUMA_DC, COEF_PER_MB, I_16x16, I_4x4, I_8x8, I_PCM, newSamples, Pic, Samples } from "./pic.ts";
import { SLICE_B, SliceHeader } from "./slice.ts";
import type { Decoded, SliceInfo, Stream } from "./stream.ts";

/** 4:2:0 samples covering whole macroblocks. Chroma strides are half the luma stride. */
export class Planes {
  readonly y: Samples;
  readonly u: Samples;
  readonly v: Samples;
  constructor(readonly w: number, readonly h: number, readonly depth = 8) {
    this.y = newSamples(w * h, depth);
    this.u = newSamples(w * h / 4, depth);
    this.v = newSamples(w * h / 4, depth);
  }
  copy(): Planes {
    const p = new Planes(this.w, this.h, this.depth);
    p.y.set(this.y), p.u.set(this.u), p.v.set(this.v);
    return p;
  }
  /** The visible part of the picture as packed planar 4:2:0. */
  cropped(sps: Sps): Samples {
    const { width: w, height: h } = sps, x0 = sps.crop[0] * 2, y0 = sps.crop[2] * 2;
    const out = newSamples(w * h * 3 / 2, this.depth);
    let o = 0;
    for (let y = 0; y < h; y++, o += w) out.set(this.y.subarray((y0 + y) * this.w + x0, (y0 + y) * this.w + x0 + w), o);
    for (const p of [this.u, this.v]) {
      const s = this.w / 2;
      for (let y = 0; y < h / 2; y++, o += w / 2) {
        const i = (y0 / 2 + y) * s + x0 / 2;
        out.set(p.subarray(i, i + w / 2), o);
      }
    }
    return out;
  }
}

export interface Recon {
  /** The decoded picture, after deblocking. */
  out: Planes;
  /** Prediction, and prediction plus residual before deblocking. Kept on request. */
  pred: Planes | null;
  pre: Planes | null;
}

/** Clipping of interpolated samples by table, which has room for the overshoot of the filters at 10 bits. */
const CLIP0 = 1536;
const clipTable = (max: number) => Uint16Array.from({ length: 4096 }, (_, i) => Math.max(0, Math.min(max, i - CLIP0)));
const CLIP_8 = clipTable(255), CLIP_10 = clipTable(1023);
const clip = (v: number, max: number) => v < 0 ? 0 : v > max ? max : v;

const NORM_4x4 = [[10, 16, 13], [11, 18, 14], [13, 20, 16], [14, 23, 18], [16, 25, 20], [18, 29, 23]];
const NORM_8x8 = [[20, 18, 32, 19, 25, 24], [22, 19, 35, 21, 28, 26], [26, 23, 42, 24, 33, 31], [28, 25, 45, 26, 35, 33],
  [32, 28, 51, 30, 40, 38], [36, 32, 58, 34, 46, 43]];

/** Weight times norm for each of the eight scaling lists and qp % 6, raster order. */
function levelScale(lists: Uint8Array[]): Int32Array[][] {
  return lists.map((w) =>
    NORM_4x4.map((_, m) => {
      const out = new Int32Array(w.length);
      for (let i = 0; i < w.length; i++) {
        if (w.length === 16) {
          const x = i & 3, y = i >> 2;
          out[i] = w[i] * NORM_4x4[m][x & 1 ? (y & 1 ? 1 : 2) : y & 1 ? 2 : 0];
        } else {
          const x = i & 7, y = i >> 3, a = x & 3, b = y & 3;
          const k = x & 1 && y & 1 ? 1 : a === 0 && b === 0 ? 0 : a === 2 && b === 2 ? 2 : x & 1 || y & 1 ? (a === 2 || b === 2 ? 5 : 3) : 4;
          out[i] = w[i] * NORM_8x8[m][k];
        }
      }
      return out;
    })
  );
}
const scaleCache = new WeakMap<Uint8Array[], Int32Array[][]>();
function scalesFor(sps: Sps, pps: Pps) {
  const lists = pps.scaling ?? sps.scaling ?? FLAT_SCALING;
  let s = scaleCache.get(lists);
  if (!s) scaleCache.set(lists, s = levelScale(lists));
  return s;
}

const CHROMA_QP = [29, 30, 31, 32, 32, 33, 34, 34, 35, 35, 36, 36, 37, 37, 37, 38, 38, 38, 39, 39, 39, 39];
/** Chroma QP that goes with a luma QP, `low` being the lowest there is. */
export function chromaQp(qp: number, offset: number, low = 0): number {
  const q = Math.max(low, Math.min(51, qp + offset));
  return q < 30 ? q : CHROMA_QP[q - 30];
}

const ALPHA = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 5, 6, 7, 8, 9, 10, 12, 13, 15, 17, 20, 22, 25, 28, 32,
  36, 40, 45, 50, 56, 63, 71, 80, 90, 101, 113, 127, 144, 162, 182, 203, 226, 255, 255];
const BETA = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16, 16, 17, 17, 18, 18];
const TC0 = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3,
    4, 4, 4, 5, 6, 6, 7, 8, 9, 10, 11, 13],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4,
    5, 5, 6, 7, 8, 8, 10, 11, 12, 13, 15, 17],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 6, 6,
    7, 8, 9, 10, 11, 13, 14, 16, 18, 20, 23, 25],
];

/** Per-slice values that reconstruction needs over and over. */
interface SliceState {
  hdr: SliceHeader;
  pps: Pps;
  scales: Int32Array[][];
  refs: [(Planes | null)[], (Planes | null)[]];
  /** Implicit bi-prediction weight of list 1, [ref0 * 32 + ref1]. */
  implicit: Int16Array | null;
}

const ZIG_X = [0, 1, 0, 1, 2, 3, 2, 3, 0, 1, 0, 1, 2, 3, 2, 3], ZIG_Y = [0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3];
/** Blocks (coding order) whose top-right neighbour comes later or never. */
const NO_TOP_RIGHT = 1 << 3 | 1 << 7 | 1 << 11 | 1 << 13 | 1 << 15 | 1 << 5;

class PictureRecon {
  private readonly pred: Planes | null;
  private readonly W: number;
  private readonly S: number;
  private readonly slices: SliceState[];
  private readonly blk = new Int32Array(64);
  private readonly dc = new Int32Array(16);
  private readonly edge = new Int32Array(33);
  private readonly tmp: Samples;
  private readonly mid = new Int32Array(24 * 24);
  private readonly a: Samples;
  private readonly b: Samples;
  private readonly aux: Samples;
  /** Added to a QP to get the one that scales coefficients, which starts at 0. */
  private readonly qpOff: number;
  /** Largest sample, and the middle of the range. */
  private readonly max: number;
  private readonly grey: number;
  private readonly clip: Uint16Array;
  private mb = 0;
  /** Set for macroblocks with one vector per list, which have no edges inside unless there are coefficients. */
  private readonly uniform: Uint8Array;

  constructor(private readonly pic: Pic, private readonly dec: Decoded, private readonly out: Planes, stream: Stream,
    refOf: (id: number) => Planes | null, keepPred: boolean) {
    this.W = pic.mbW;
    this.S = pic.mbW * 16;
    this.uniform = new Uint8Array(pic.n);
    this.pred = keepPred ? new Planes(out.w, out.h, out.depth) : null;
    this.tmp = newSamples(24 * 24, out.depth);
    this.a = newSamples(256, out.depth), this.b = newSamples(256, out.depth), this.aux = newSamples(256, out.depth);
    this.qpOff = qpOffset(out.depth);
    // Without "this", the bundler takes "<out" for the start of a type parameter.
    this.max = (1 << this.out.depth) - 1, this.grey = 1 << (this.out.depth - 1);
    this.clip = out.depth > 8 ? CLIP_10 : CLIP_8;
    this.slices = dec.info.slices.map((s) => ({
      hdr: s.hdr,
      pps: s.pps,
      scales: scalesFor(s.sps, s.pps),
      refs: [s.lists[0].map(refOf), s.lists[1].map(refOf)],
      implicit: s.hdr.type === SLICE_B && s.pps.weightedBipredIdc === 2 ? implicitWeights(s, dec.info.poc, stream) : null,
    }));
  }

  run(): Planes | null {
    const { pic } = this;
    for (let mb = 0; mb < pic.n; mb++) {
      if (pic.sliceId[mb] < 0) continue;
      this.mb = mb;
      const cls = pic.cls[mb];
      if (cls === I_PCM) this.pcm();
      else if (cls <= I_16x16) this.intra(cls);
      else {
        this.inter();
        this.keepPred();
        this.addLuma(pic.t8[mb] !== 0, 3);
      }
      if (cls !== I_PCM) this.addChroma(cls <= I_16x16 ? 0 : 3);
    }
    return this.pred;
  }

  private slice(): SliceState {
    return this.slices[this.pic.sliceId[this.mb]];
  }

  /** Copy this macroblock's samples to the prediction planes. Must run before any residual is added. */
  private keepPred(luma = true, chroma = true) {
    const p = this.pred;
    if (!p) return;
    const x = this.mb % this.W, y = (this.mb / this.W) | 0;
    if (luma) copyBlock(this.out.y, p.y, this.S, x * 16, y * 16, 16);
    if (chroma) {
      copyBlock(this.out.u, p.u, this.S / 2, x * 8, y * 8, 8);
      copyBlock(this.out.v, p.v, this.S / 2, x * 8, y * 8, 8);
    }
  }

  private pcm() {
    const s = this.pic.pcm!.get(this.mb)!, x = this.mb % this.W, y = (this.mb / this.W) | 0, S = this.S;
    for (let i = 0; i < 16; i++) this.out.y.set(s.subarray(i * 16, i * 16 + 16), (y * 16 + i) * S + x * 16);
    for (let i = 0; i < 8; i++) {
      const o = (y * 8 + i) * (S / 2) + x * 8;
      this.out.u.set(s.subarray(256 + i * 8, 264 + i * 8), o);
      this.out.v.set(s.subarray(320 + i * 8, 328 + i * 8), o);
    }
    this.keepPred();
  }

  // ---- residual ------------------------------------------------------------

  // QPs here count from 0 at any depth.

  /** Dequantise and add one 4x4 block. A DC computed elsewhere is passed in `dc`. */
  private add4x4(plane: Samples, stride: number, o: number, co: number, scale: Int32Array, qp: number, first: number, dc: number) {
    const c = this.pic.coef!, d = this.blk, q = (qp / 6) | 0, max = this.max;
    d.fill(0, 0, 16);
    if (first) d[0] = dc;
    for (let i = first; i < 16; i++) {
      const v = c[co + i];
      if (!v) continue;
      const r = ZIGZAG_4x4[i];
      d[r] = q >= 4 ? (v * scale[r]) << (q - 4) : (v * scale[r] + (1 << (3 - q))) >> (4 - q);
    }
    for (let i = 0; i < 16; i += 4) {
      const e = d[i] + d[i + 2], f = d[i] - d[i + 2], g = (d[i + 1] >> 1) - d[i + 3], h = d[i + 1] + (d[i + 3] >> 1);
      d[i] = e + h, d[i + 1] = f + g, d[i + 2] = f - g, d[i + 3] = e - h;
    }
    for (let i = 0; i < 4; i++) {
      const e = d[i] + d[i + 8], f = d[i] - d[i + 8], g = (d[i + 4] >> 1) - d[i + 12], h = d[i + 4] + (d[i + 12] >> 1);
      const p = o + i;
      plane[p] = clip(plane[p] + ((e + h + 32) >> 6), max);
      plane[p + stride] = clip(plane[p + stride] + ((f + g + 32) >> 6), max);
      plane[p + stride * 2] = clip(plane[p + stride * 2] + ((f - g + 32) >> 6), max);
      plane[p + stride * 3] = clip(plane[p + stride * 3] + ((e - h + 32) >> 6), max);
    }
  }

  private add8x8(o: number, co: number, scale: Int32Array, qp: number, cavlc: boolean) {
    const c = this.pic.coef!, d = this.blk, q = (qp / 6) | 0, plane = this.out.y, S = this.S, max = this.max;
    d.fill(0);
    for (let i = 0; i < 64; i++) {
      const v = c[co + i];
      if (!v) continue;
      // CAVLC codes an 8x8 block as four interleaved 4x4 blocks.
      const r = ZIGZAG_8x8[cavlc ? (i & 15) * 4 + (i >> 4) : i];
      d[r] = q >= 6 ? (v * scale[r]) << (q - 6) : (v * scale[r] + (1 << (5 - q))) >> (6 - q);
    }
    for (let i = 0; i < 64; i += 8) idct8(d, i, 1);
    for (let i = 0; i < 8; i++) {
      idct8(d, i, 8);
      for (let y = 0; y < 8; y++) plane[o + y * S + i] = clip(plane[o + y * S + i] + ((d[y * 8 + i] + 32) >> 6), max);
    }
  }

  private lumaOrigin(): number {
    return ((this.mb / this.W) | 0) * 16 * this.S + (this.mb % this.W) * 16;
  }

  /** Add the luma residual of a macroblock that was predicted whole. */
  private addLuma(t8: boolean, list: number) {
    const { pic, mb } = this;
    if (!(pic.cbp[mb] & 15)) return;
    const st = this.slice(), qp = pic.qp[mb] + this.qpOff, o = this.lumaOrigin(), co = mb * COEF_PER_MB;
    for (let b8 = 0; b8 < 4; b8++) {
      if (!((pic.cbp[mb] >> b8) & 1)) continue;
      if (t8) {
        this.add8x8(o + (b8 & 1) * 8 + (b8 >> 1) * 8 * this.S, co + b8 * 64, st.scales[list === 0 ? 6 : 7][qp % 6], qp, !st.pps.cabac);
        continue;
      }
      for (let i = b8 * 4; i < b8 * 4 + 4; i++) {
        if ((pic.cbf[mb] >> (ZIG_Y[i] * 4 + ZIG_X[i])) & 1) {
          this.add4x4(this.out.y, this.S, o + ZIG_X[i] * 4 + ZIG_Y[i] * 4 * this.S, co + i * 16, st.scales[list][qp % 6], qp, 0, 0);
        }
      }
    }
  }

  private addChroma(list: number) {
    const { pic, mb } = this, cc = pic.cbp[mb] >> 4;
    if (!cc) return;
    const st = this.slice(), S = this.S / 2, o = ((mb / this.W) | 0) * 8 * S + (mb % this.W) * 8;
    const c = pic.coef!, co = mb * COEF_PER_MB;
    for (let p = 0; p < 2; p++) {
      const plane = p ? this.out.v : this.out.u;
      const qp = chromaQp(pic.qp[mb], p ? st.pps.secondChromaQpOffset : st.pps.chromaQpOffset, -this.qpOff) + this.qpOff;
      const scale = st.scales[list + 1 + p][qp % 6], q = (qp / 6) | 0, d = co + COEF_CHROMA_DC + p * 4;
      const c0 = c[d], c1 = c[d + 1], c2 = c[d + 2], c3 = c[d + 3];
      const dc = [c0 + c1 + c2 + c3, c0 - c1 + c2 - c3, c0 + c1 - c2 - c3, c0 - c1 - c2 + c3];
      for (let s = 0; s < 4; s++) {
        const v = ((dc[s] * scale[0]) << q) >> 5;
        if (v || (pic.cbf[mb] >> (16 + p * 4 + s)) & 1) {
          this.add4x4(plane, S, o + (s & 1) * 4 + (s >> 1) * 4 * S, co + COEF_CHROMA_AC + (p * 4 + s) * 16, scale, qp, 1, v);
        }
      }
    }
  }

  // ---- intra prediction ----------------------------------------------------

  /** A neighbouring macroblock whose samples intra prediction may use. */
  private usable(mb: number, ok: boolean): boolean {
    const pic = this.pic;
    return ok && pic.sliceId[mb] === pic.sliceId[this.mb] && !(this.slice().pps.constrainedIntra && pic.cls[mb] > I_PCM);
  }

  private intra(cls: number) {
    const { pic, mb, W, S } = this;
    const x = mb % W, y = (mb / W) | 0, o = this.lumaOrigin();
    const A = this.usable(mb - 1, x > 0), B = this.usable(mb - W, y > 0);
    const C = this.usable(mb - W + 1, y > 0 && x < W - 1), D = this.usable(mb - W - 1, y > 0 && x > 0);
    const st = this.slice(), qp = pic.qp[mb] + this.qpOff, co = mb * COEF_PER_MB, plane = this.out.y;
    if (cls === I_16x16) {
      predSquare(plane, S, o, 16, pic.i16Mode[mb] === 2 ? DC : pic.i16Mode[mb] === 0 ? V : pic.i16Mode[mb] === 1 ? H : PLANE, A, B, this.max);
      this.keepPred(true, false);
      const scale = st.scales[0][qp % 6], dc = this.dc, c = pic.coef!, q = (qp / 6) | 0;
      for (let i = 0; i < 16; i++) dc[ZIGZAG_4x4[i]] = c[co + COEF_LUMA_DC + i];
      for (let i = 0; i < 4; i++) had4(dc, i * 4, 1);
      for (let i = 0; i < 4; i++) had4(dc, i, 4);
      for (let i = 0; i < 16; i++) {
        const r = ZIG_Y[i] * 4 + ZIG_X[i], f = dc[r] * scale[0];
        const v = q >= 6 ? f << (q - 6) : (f + (1 << (5 - q))) >> (6 - q);
        if (v || (pic.cbf[mb] >> r) & 1) this.add4x4(plane, S, o + ZIG_X[i] * 4 + ZIG_Y[i] * 4 * S, co + i * 16, scale, qp, 1, v);
      }
    } else if (cls === I_8x8) {
      for (let b8 = 0; b8 < 4; b8++) {
        const bx = b8 & 1, by = b8 >> 1, p = o + bx * 8 + by * 8 * S;
        this.edges8(p, bx ? true : A, by ? true : B, b8 === 0 ? B : b8 === 1 ? C : b8 === 2, b8 === 0 ? D : b8 === 1 ? B : b8 === 2 ? A : true);
        predDirectional(plane, S, p, 8, pic.ipred[mb * 16 + by * 8 + bx * 2], this.edge, bx ? true : A, by ? true : B, this.grey);
        if (this.pred) copyBlock(plane, this.pred.y, S, x * 16 + bx * 8, y * 16 + by * 8, 8);
        if ((pic.cbp[mb] >> b8) & 1) this.add8x8(p, co + b8 * 64, st.scales[6][qp % 6], qp, !st.pps.cabac);
      }
    } else if (cls === I_4x4) {
      for (let i = 0; i < 16; i++) {
        const bx = ZIG_X[i], by = ZIG_Y[i], p = o + bx * 4 + by * 4 * S;
        const left = bx ? true : A, top = by ? true : B;
        const tr = by === 0 ? (bx === 3 ? C : B) : !((NO_TOP_RIGHT >> i) & 1);
        const tl = bx && by ? true : by ? A : bx ? B : D;
        this.edges4(p, left, top, tr, tl);
        predDirectional(plane, S, p, 4, pic.ipred[mb * 16 + by * 4 + bx], this.edge, left, top, this.grey);
        if (this.pred) copyBlock(plane, this.pred.y, S, x * 16 + bx * 4, y * 16 + by * 4, 4);
        if ((pic.cbf[mb] >> (by * 4 + bx)) & 1) this.add4x4(plane, S, p, co + i * 16, st.scales[0][qp % 6], qp, 0, 0);
      }
    }
    const CS = S / 2, oc = y * 8 * CS + x * 8, m = pic.chromaMode[mb];
    for (const c of [this.out.u, this.out.v]) {
      if (m === 0) predChromaDc(c, CS, oc, A, B, this.grey);
      else predSquare(c, CS, oc, 8, m === 1 ? H : m === 2 ? V : PLANE, A, B, this.max);
    }
    this.keepPred(false, true);
  }

  // `edge` holds the neighbours of a block as one line: left column bottom to top, corner at 16, top row, top right.

  private edges4(p: number, left: boolean, top: boolean, tr: boolean, tl: boolean) {
    const e = this.edge, s = this.out.y, S = this.S;
    if (left) for (let i = 0; i < 4; i++) e[15 - i] = s[p + i * S - 1];
    if (tl) e[16] = s[p - S - 1];
    if (top) {
      for (let i = 0; i < 4; i++) e[17 + i] = s[p - S + i];
      for (let i = 4; i < 8; i++) e[17 + i] = tr ? s[p - S + i] : e[20];
    }
  }

  private edges8(p: number, left: boolean, top: boolean, tr: boolean, tl: boolean) {
    const e = this.edge, s = this.out.y, S = this.S;
    const c = tl ? s[p - S - 1] : 0;
    if (top) {
      const t = (i: number) => s[p - S + (i > 7 && !tr ? 7 : i)];
      e[17] = tl ? (c + 2 * t(0) + t(1) + 2) >> 2 : (3 * t(0) + t(1) + 2) >> 2;
      for (let i = 1; i < 15; i++) e[17 + i] = (t(i - 1) + 2 * t(i) + t(i + 1) + 2) >> 2;
      e[32] = (t(14) + 3 * t(15) + 2) >> 2;
    }
    if (left) {
      const l = (i: number) => s[p + i * S - 1];
      e[15] = tl ? (c + 2 * l(0) + l(1) + 2) >> 2 : (3 * l(0) + l(1) + 2) >> 2;
      for (let i = 1; i < 7; i++) e[15 - i] = (l(i - 1) + 2 * l(i) + l(i + 1) + 2) >> 2;
      e[8] = (l(6) + 3 * l(7) + 2) >> 2;
    }
    if (tl) {
      const t = top ? s[p - S] : 0, l = left ? s[p - 1] : 0;
      e[16] = top && left ? (l + 2 * c + t + 2) >> 2 : top ? (3 * c + t + 2) >> 2 : left ? (3 * c + l + 2) >> 2 : c;
    }
  }

  // ---- inter prediction ----------------------------------------------------

  private inter() {
    const { pic, mb } = this, ref = pic.ref, mv = pic.mv, r = mb * 8, m = mb * 64;
    const same = (l: number, x: number, y: number, n: number) => {
      const o = m + l * 32 + (y * 4 + x) * 2, mx = mv[o], my = mv[o + 1];
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const k = o + (j * 4 + i) * 2;
          if (mv[k] !== mx || mv[k + 1] !== my) return false;
        }
      }
      return true;
    };
    let whole = true;
    for (let l = 0; l < 2 && whole; l++) {
      const v = ref[r + l * 4];
      whole = ref[r + l * 4 + 1] === v && ref[r + l * 4 + 2] === v && ref[r + l * 4 + 3] === v && (v < 0 || same(l, 0, 0, 4));
    }
    if (whole) {
      this.uniform[mb] = 1;
      return this.block(0, 0, 4);
    }
    for (let b8 = 0; b8 < 4; b8++) {
      const x = (b8 & 1) * 2, y = b8 & 2;
      if ((ref[r + b8] < 0 || same(0, x, y, 2)) && (ref[r + 4 + b8] < 0 || same(1, x, y, 2))) this.block(x, y, 2);
      else for (let s = 0; s < 4; s++) this.block(x + (s & 1), y + (s >> 1), 1);
    }
  }

  /** Predict an n x n square of 4x4 blocks that share references and vectors. */
  private block(bx: number, by: number, n: number) {
    const { pic, mb, W, S, a, b } = this, st = this.slice();
    const b8 = (by >> 1) * 2 + (bx >> 1), r0 = pic.ref[mb * 8 + b8], r1 = pic.ref[mb * 8 + 4 + b8];
    const px = (mb % W) * 16 + bx * 4, py = ((mb / W) | 0) * 16 + by * 4;
    const m0 = mb * 64 + (by * 4 + bx) * 2, w = st.hdr.weights, max = this.max;
    // Weighting offsets are coded in units of 8 bits.
    const up = this.out.depth - 8;
    const f0 = r0 >= 0 ? st.refs[0][r0] : null, f1 = r1 >= 0 ? st.refs[1][r1] : null;
    for (let p = 0; p < 3; p++) {
      const c = p > 0, size = c ? n * 2 : n * 4, stride = c ? S / 2 : S, x = c ? px >> 1 : px, y = c ? py >> 1 : py;
      const dst = p === 0 ? this.out.y : p === 1 ? this.out.u : this.out.v, o = y * stride + x;
      const denom = w ? (c ? w.chromaDenom : w.lumaDenom) : 0;
      if (r0 >= 0 && r1 >= 0) {
        this.fetch(f0, p, x, y, m0, size, a, 0, size);
        this.fetch(f1, p, x, y, m0 + 32, size, b, 0, size);
        if (w) {
          const e0 = w.w[0][r0], e1 = w.w[1][r1], d = 1 << denom;
          const w0 = e0 ? e0[p * 2] : d, w1 = e1 ? e1[p * 2] : d;
          const off = (((e0 ? e0[p * 2 + 1] : 0) << up) + ((e1 ? e1[p * 2 + 1] : 0) << up) + 1) >> 1;
          for (let j = 0, i = 0; j < size; j++) for (let k = o + j * stride, e = k + size; k < e; k++, i++) dst[k] = clip(((a[i] * w0 + b[i] * w1 + d) >> (denom + 1)) + off, max);
        } else {
          const w1 = st.implicit ? st.implicit[r0 * 32 + r1] : 32, w0 = 64 - w1;
          if (w1 === 32) for (let j = 0, i = 0; j < size; j++) for (let k = o + j * stride, e = k + size; k < e; k++, i++) dst[k] = (a[i] + b[i] + 1) >> 1;
          else for (let j = 0, i = 0; j < size; j++) for (let k = o + j * stride, e = k + size; k < e; k++, i++) dst[k] = clip((a[i] * w0 + b[i] * w1 + 32) >> 6, max);
        }
      } else {
        const l = r0 >= 0 ? 0 : 1, e = w ? w.w[l][l ? r1 : r0] : null;
        this.fetch(l ? f1 : f0, p, x, y, m0 + l * 32, size, dst, o, stride);
        if (e) {
          const wt = e[p * 2], off = e[p * 2 + 1] << up, round = denom ? 1 << (denom - 1) : 0;
          for (let j = 0; j < size; j++) for (let k = o + j * stride, q = k + size; k < q; k++) dst[k] = clip(((dst[k] * wt + round) >> denom) + off, max);
        }
      }
    }
  }

  /** Interpolate a block of plane `p` at the vector at index `m`, to `dst` from `o` on with `D` samples per row. */
  private fetch(f: Planes | null, p: number, x: number, y: number, m: number, size: number, dst: Samples, o: number, D: number) {
    const mv = this.pic.mv;
    if (!f) for (let j = 0; j < size; j++) dst.fill(this.grey, o + j * D, o + j * D + size);
    else if (p === 0) this.luma(f.y, f.w, f.h, x, y, mv[m], mv[m + 1], size, dst, o, D);
    else this.chroma(p === 1 ? f.u : f.v, f.w / 2, f.h / 2, x, y, mv[m], mv[m + 1], size, dst, o, D);
  }

  private srcO = 0;
  private srcS = 0;
  /** Point at reference samples, through a clamped copy when the block reaches outside the picture. */
  private source(s: Samples, stride: number, h: number, x: number, y: number, before: number, size: number): Samples {
    x -= before, y -= before;
    if (x >= 0 && y >= 0 && x + size <= stride && y + size <= h) {
      this.srcO = (y + before) * stride + x + before;
      this.srcS = stride;
      return s;
    }
    const t = this.tmp;
    for (let j = 0; j < size; j++) {
      const row = Math.max(0, Math.min(h - 1, y + j)) * stride;
      for (let i = 0; i < size; i++) t[j * 24 + i] = s[row + Math.max(0, Math.min(stride - 1, x + i))];
    }
    this.srcO = before * 24 + before;
    this.srcS = 24;
    return t;
  }

  private luma(ref: Samples, stride: number, h: number, x: number, y: number, mx: number, my: number, n: number, dst: Samples, d: number, D: number) {
    const fx = mx & 3, fy = my & 3, clip = this.clip;
    if (!fx && !fy) {
      const s = this.source(ref, stride, h, x + (mx >> 2), y + (my >> 2), 0, n);
      return void copyOut(s, this.srcO, this.srcS, n, dst, d, D);
    }
    const s = this.source(ref, stride, h, x + (mx >> 2), y + (my >> 2), 2, n + 5), o = this.srcO, S = this.srcS;
    if (!fy) {
      halfH(s, o, S, n, dst, d, D, clip);
      if (fx !== 2) avgWith(s, o + (fx >> 1), S, n, dst, d, D);
    } else if (!fx) {
      halfV(s, o, S, n, dst, d, D, clip);
      if (fy !== 2) avgWith(s, o + (fy >> 1) * S, S, n, dst, d, D);
    } else if (fx === 2 || fy === 2) {
      this.halfHV(s, o, S, n, dst, d, D);
      if (fx === 2 && fy === 2) return;
      if (fx === 2) halfH(s, o + (fy >> 1) * S, S, n, this.aux, 0, n, clip);
      else halfV(s, o + (fx >> 1), S, n, this.aux, 0, n, clip);
      avgWith(this.aux, 0, n, n, dst, d, D);
    } else {
      halfH(s, o + (fy >> 1) * S, S, n, dst, d, D, clip);
      halfV(s, o + (fx >> 1), S, n, this.aux, 0, n, clip);
      avgWith(this.aux, 0, n, n, dst, d, D);
    }
  }

  private halfHV(s: Samples, o: number, S: number, n: number, dst: Samples, d: number, D: number) {
    const m = this.mid, clip = this.clip;
    for (let j = 0, k = 0; j < n + 5; j++) {
      let p = o + (j - 2) * S, a = s[p - 2], b = s[p - 1], c = s[p], e = s[p + 1], f = s[p + 2];
      for (const end = p + n; p < end; p++) {
        const g = s[p + 3];
        m[k++] = a + g - 5 * (b + f) + 20 * (c + e);
        a = b, b = c, c = e, e = f, f = g;
      }
    }
    for (let j = 0, k = 0; j < n; j++) {
      for (let q = d + j * D, e = q + n; q < e; q++, k++) {
        const v = m[k] + m[k + 5 * n] - 5 * (m[k + n] + m[k + 4 * n]) + 20 * (m[k + 2 * n] + m[k + 3 * n]);
        dst[q] = clip[((v + 512) >> 10) + CLIP0];
      }
    }
  }

  private chroma(ref: Samples, stride: number, h: number, x: number, y: number, mx: number, my: number, n: number, dst: Samples, d: number, D: number) {
    const fx = mx & 7, fy = my & 7, more = fx || fy ? 1 : 0;
    const s = this.source(ref, stride, h, x + (mx >> 3), y + (my >> 3), 0, n + more), o = this.srcO, S = this.srcS;
    if (!more) return void copyOut(s, o, S, n, dst, d, D);
    const a = (8 - fx) * (8 - fy), b = fx * (8 - fy), c = (8 - fx) * fy, e = fx * fy;
    for (let j = 0; j < n; j++) {
      let p = o + j * S, l = s[p], m = s[p + S];
      for (let q = d + j * D, end = q + n; q < end; q++) {
        p++;
        const r = s[p], t = s[p + S];
        dst[q] = (a * l + b * r + c * m + e * t + 32) >> 6;
        l = r, m = t;
      }
    }
  }

  // ---- deblocking ----------------------------------------------------------

  deblock() {
    const { pic, W, S, qpOff } = this, n = pic.n, up = this.out.depth - 8, bs = new Uint8Array(4), CS = S / 2;
    const { y: Y, u: U, v: V_ } = this.out;
    for (let mb = 0; mb < n; mb++) {
      if (pic.sliceId[mb] < 0) continue;
      const st = this.slices[pic.sliceId[mb]], idc = st.hdr.deblockIdc;
      if (idc === 1) continue;
      const x = mb % W, y = (mb / W) | 0, oy = y * 16 * S + x * 16, oc = y * 8 * CS + x * 8;
      const aOff = st.hdr.alphaOffset, bOff = st.hdr.betaOffset, t8 = pic.t8[mb] !== 0, edges = this.uniform[mb] && !pic.nz[mb] ? 1 : 4;
      for (let dir = 0; dir < 2; dir++) {
        const nmb = dir ? mb - W : mb - 1, across = dir ? 1 : S, along = dir ? S : 1;
        const cAcross = dir ? 1 : CS, cAlong = dir ? CS : 1;
        for (let e = 0; e < edges; e++) {
          let p = mb;
          if (e === 0) {
            if (dir ? y === 0 : x === 0) continue;
            p = nmb;
            if (pic.sliceId[p] < 0 || (idc === 2 && pic.sliceId[p] !== pic.sliceId[mb])) continue;
          } else if (t8 && e & 1) continue;
          if (!this.strengths(mb, p, e, dir, bs)) continue;
          const qp = (pic.qp[mb] + pic.qp[p] + 1) >> 1;
          filterLuma(Y, oy + e * 4 * along, along, across, qp + aOff, qp + bOff, bs, up);
          if (e & 1) continue;
          for (let c = 0; c < 2; c++) {
            const off = c ? st.pps.secondChromaQpOffset : st.pps.chromaQpOffset;
            const cq = (chromaQp(pic.qp[mb], off, -qpOff) + chromaQp(pic.qp[p], off, -qpOff) + 1) >> 1;
            filterChroma(c ? V_ : U, oc + e * 2 * cAlong, cAlong, cAcross, cq + aOff, cq + bOff, bs, up);
          }
        }
      }
    }
  }

  /** Boundary strengths of the four 4x4 pairs along edge `e`. Returns false when all are zero. */
  private strengths(mb: number, p: number, e: number, dir: number, bs: Uint8Array): boolean {
    const pic = this.pic;
    if (pic.cls[mb] <= I_PCM || pic.cls[p] <= I_PCM) {
      bs.fill(e === 0 ? 4 : 3);
      return true;
    }
    let any = 0;
    for (let k = 0; k < 4; k++) {
      const q4 = dir ? e * 4 + k : k * 4 + e, p4 = e === 0 ? (dir ? 12 + k : k * 4 + 3) : dir ? q4 - 4 : q4 - 1;
      any |= bs[k] = (pic.nz[mb] >> q4) & 1 || (pic.nz[p] >> p4) & 1 ? 2 : this.motionDiffers(mb, q4, p, p4) ? 1 : 0;
    }
    return any !== 0;
  }

  private motionDiffers(m: number, a: number, n: number, b: number): boolean {
    const { refPic, mv } = this.pic;
    const ra = m * 8 + (a >> 3) * 2 + ((a & 3) >> 1), rb = n * 8 + (b >> 3) * 2 + ((b & 3) >> 1);
    const a0 = refPic[ra], a1 = refPic[ra + 4], b0 = refPic[rb], b1 = refPic[rb + 4];
    if (!((a0 === b0 && a1 === b1) || (a0 === b1 && a1 === b0))) return true;
    const ma = m * 64 + a * 2, mb = n * 64 + b * 2;
    // The usual case first.
    if (a1 < 0 && b1 < 0) return far(mv, ma, mb);
    const straight = (a0 >= 0 && far(mv, ma, mb)) || (a1 >= 0 && far(mv, ma + 32, mb + 32));
    if (a0 !== a1 && a0 === b0) return straight;
    const crossed = (a0 >= 0 && far(mv, ma, mb + 32)) || (a1 >= 0 && far(mv, ma + 32, mb));
    if (a0 === a1) return straight && crossed;
    return a0 === b0 ? straight : crossed;
  }
}

/** Whether two vectors are a sample or more apart. */
function far(mv: Int16Array, i: number, j: number): boolean {
  const x = mv[i] - mv[j], y = mv[i + 1] - mv[j + 1];
  return x >= 4 || x <= -4 || y >= 4 || y <= -4;
}

function implicitWeights(s: SliceInfo, poc: number, stream: Stream): Int16Array {
  const out = new Int16Array(32 * 32).fill(32), clip = (v: number) => Math.max(-128, Math.min(127, v));
  s.lists[0].forEach((i0, a) =>
    s.lists[1].forEach((i1, b) => {
      if (i0 < 0 || i1 < 0) return;
      const p0 = stream.pics[i0].poc, p1 = stream.pics[i1].poc, tb = clip(poc - p0), td = clip(p1 - p0);
      if (td === 0) return;
      const tx = Math.trunc((16384 + Math.abs(Math.trunc(td / 2))) / td);
      const w = Math.max(-1024, Math.min(1023, (tb * tx + 32) >> 6)) >> 2;
      if (w >= -64 && w <= 128) out[a * 32 + b] = w;
    })
  );
  return out;
}

function copyBlock(s: Samples, d: Samples, stride: number, x: number, y: number, n: number) {
  for (let j = 0; j < n; j++) {
    const o = (y + j) * stride + x;
    for (let i = 0; i < n; i++) d[o + i] = s[o + i];
  }
}

// The interpolation functions write n x n samples to `dst` from `d` on, with `D` samples per row.

function copyOut(s: Samples, o: number, S: number, n: number, dst: Samples, d: number, D: number) {
  for (let j = 0; j < n; j++) for (let p = o + j * S, q = d + j * D, e = q + n; q < e;) dst[q++] = s[p++];
}

function avgWith(s: Samples, o: number, S: number, n: number, dst: Samples, d: number, D: number) {
  for (let j = 0; j < n; j++) for (let p = o + j * S, q = d + j * D, e = q + n; q < e; q++) dst[q] = (dst[q] + s[p++] + 1) >> 1;
}

function halfH(s: Samples, o: number, S: number, n: number, dst: Samples, d: number, D: number, clip: Uint16Array) {
  for (let j = 0; j < n; j++) {
    let p = o + j * S, a = s[p - 2], b = s[p - 1], c = s[p], e = s[p + 1], f = s[p + 2];
    p += 3;
    for (let q = d + j * D, end = q + n; q < end; q++) {
      const g = s[p++];
      dst[q] = clip[((a + g - 5 * (b + f) + 20 * (c + e) + 16) >> 5) + CLIP0];
      a = b, b = c, c = e, e = f, f = g;
    }
  }
}

function halfV(s: Samples, o: number, S: number, n: number, dst: Samples, d: number, D: number, clip: Uint16Array) {
  const S2 = 2 * S, S3 = 3 * S;
  for (let j = 0; j < n; j++) {
    for (let p = o + j * S, q = d + j * D, e = q + n; q < e; q++, p++) {
      dst[q] = clip[((s[p - S2] + s[p + S3] - 5 * (s[p - S] + s[p + S2]) + 20 * (s[p] + s[p + S]) + 16) >> 5) + CLIP0];
    }
  }
}

function had4(d: Int32Array, o: number, s: number) {
  const a = d[o], b = d[o + s], c = d[o + 2 * s], e = d[o + 3 * s];
  d[o] = a + b + c + e, d[o + s] = a + b - c - e, d[o + 2 * s] = a - b - c + e, d[o + 3 * s] = a - b + c - e;
}

function idct8(d: Int32Array, o: number, s: number) {
  const d0 = d[o], d1 = d[o + s], d2 = d[o + 2 * s], d3 = d[o + 3 * s], d4 = d[o + 4 * s], d5 = d[o + 5 * s], d6 = d[o + 6 * s], d7 = d[o + 7 * s];
  const a0 = d0 + d4, a2 = d0 - d4, a4 = (d2 >> 1) - d6, a6 = (d6 >> 1) + d2;
  const b0 = a0 + a6, b2 = a2 + a4, b4 = a2 - a4, b6 = a0 - a6;
  const a1 = -d3 + d5 - d7 - (d7 >> 1), a3 = d1 + d7 - d3 - (d3 >> 1), a5 = -d1 + d7 + d5 + (d5 >> 1), a7 = d3 + d5 + d1 + (d1 >> 1);
  const b1 = (a7 >> 2) + a1, b3 = a3 + (a5 >> 2), b5 = (a3 >> 2) - a5, b7 = a7 - (a1 >> 2);
  d[o] = b0 + b7, d[o + s] = b2 + b5, d[o + 2 * s] = b4 + b3, d[o + 3 * s] = b6 + b1;
  d[o + 4 * s] = b6 - b1, d[o + 5 * s] = b4 - b3, d[o + 6 * s] = b2 - b5, d[o + 7 * s] = b0 - b7;
}

// ---- intra predictors --------------------------------------------------------

const V = 0, H = 1, DC = 2, PLANE = 3;

/** Intra 16x16 luma, and 8x8 chroma other than DC. */
function predSquare(s: Samples, S: number, o: number, n: number, mode: number, left: boolean, top: boolean, max: number) {
  if (mode === V) {
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) s[o + y * S + x] = s[o - S + x];
  } else if (mode === H) {
    for (let y = 0; y < n; y++) s.fill(s[o + y * S - 1], o + y * S, o + y * S + n);
  } else if (mode === DC) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += (top ? s[o - S + i] : 0) + (left ? s[o + i * S - 1] : 0);
    const v = top && left ? (sum + n) >> 5 : top || left ? (sum + 8) >> 4 : (max + 1) >> 1;
    for (let y = 0; y < n; y++) s.fill(v, o + y * S, o + y * S + n);
  } else {
    const c = n / 2;
    let h = 0, v = 0;
    for (let i = 1; i <= c; i++) {
      h += i * (s[o - S + c - 1 + i] - s[o - S + c - 1 - i]);
      v += i * (s[o + (c - 1 + i) * S - 1] - s[o + (c - 1 - i) * S - 1]);
    }
    const b = n === 16 ? (5 * h + 32) >> 6 : (34 * h + 32) >> 6, g = n === 16 ? (5 * v + 32) >> 6 : (34 * v + 32) >> 6;
    const a = 16 * (s[o + (n - 1) * S - 1] + s[o - S + n - 1]);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) s[o + y * S + x] = clip((a + b * (x - c + 1) + g * (y - c + 1) + 16) >> 5, max);
    }
  }
}

function predChromaDc(s: Samples, S: number, o: number, left: boolean, top: boolean, grey: number) {
  for (let k = 0; k < 4; k++) {
    const x = (k & 1) * 4, y = (k >> 1) * 4, p = o + y * S + x;
    let l = 0, t = 0;
    for (let i = 0; i < 4; i++) {
      if (left) l += s[p - x + i * S - 1];
      if (top) t += s[p - y * S - S + i];
    }
    let v: number;
    if (k === 1) v = top ? (t + 2) >> 2 : left ? (l + 2) >> 2 : grey;
    else if (k === 2) v = left ? (l + 2) >> 2 : top ? (t + 2) >> 2 : grey;
    else v = top && left ? (t + l + 4) >> 3 : top ? (t + 2) >> 2 : left ? (l + 2) >> 2 : grey;
    for (let j = 0; j < 4; j++) s.fill(v, p + j * S, p + j * S + 4);
  }
}

/** Intra 4x4 and 8x8, from the neighbours laid out along `e` with the corner at index 16. */
function predDirectional(s: Samples, S: number, o: number, n: number, mode: number, e: Int32Array, left: boolean, top: boolean, grey: number) {
  const f3 = (i: number) => (e[i - 1] + 2 * e[i] + e[i + 1] + 2) >> 2, f2 = (i: number) => (e[i] + e[i + 1] + 1) >> 1;
  const T = 17, L = 15, last = 2 * n - 1;
  if (mode === 2) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += (top ? e[T + i] : 0) + (left ? e[L - i] : 0);
    const sh = n === 4 ? 2 : 3;
    const v = top && left ? (sum + n) >> (sh + 1) : top || left ? (sum + n / 2) >> sh : grey;
    for (let y = 0; y < n; y++) s.fill(v, o + y * S, o + y * S + n);
    return;
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let v: number;
      switch (mode) {
        case 0:
          v = e[T + x];
          break;
        case 1:
          v = e[L - y];
          break;
        case 3: // diagonal down left
          v = x + y === last - 1 ? (e[T + last - 1] + 3 * e[T + last] + 2) >> 2 : f3(T + x + y + 1);
          break;
        case 4: // diagonal down right
          v = f3(16 + x - y);
          break;
        case 5: { // vertical right
          const z = 2 * x - y;
          v = z >= 0 ? (z & 1 ? f3(16 + x - (y >> 1)) : f2(16 + x - (y >> 1))) : z === -1 ? f3(16) : f3(16 + 2 * x - y + 1);
          break;
        }
        case 6: { // horizontal down
          const z = 2 * y - x;
          v = z >= 0 ? (z & 1 ? f3(16 - (y - (x >> 1))) : f2(15 - (y - (x >> 1)))) : z === -1 ? f3(16) : f3(16 + x - 2 * y - 1);
          break;
        }
        case 7: { // vertical left
          const i = T + x + (y >> 1);
          v = y & 1 ? f3(i + 1) : f2(i);
          break;
        }
        default: { // horizontal up
          const z = x + 2 * y, i = y + (x >> 1), end = 2 * n - 3;
          v = z > end ? e[L - n + 1] : z === end ? (e[L - n + 2] + 3 * e[L - n + 1] + 2) >> 2 : z & 1 ? f3(L - i - 1) : f2(L - i - 1);
        }
      }
      s[o + y * S + x] = v;
    }
  }
}

// ---- loop filter ---------------------------------------------------------------

/** Filter 16 samples along an edge. `d` steps across the edge, `a` along it. `up` is the depth above 8 bits. */
function filterLuma(s: Samples, o: number, d: number, a: number, ia: number, ib: number, bs: Uint8Array, up: number) {
  ia = ia < 0 ? 0 : ia > 51 ? 51 : ia;
  ib = ib < 0 ? 0 : ib > 51 ? 51 : ib;
  const alpha = ALPHA[ia] << up, beta = BETA[ib] << up, max = (256 << up) - 1;
  if (!alpha || !beta) return;
  for (let i = 0; i < 16; i++, o += a) {
    const b = bs[i >> 2];
    if (!b) continue;
    const p0 = s[o - d], p1 = s[o - 2 * d], q0 = s[o], q1 = s[o + d];
    if (Math.abs(p0 - q0) >= alpha || Math.abs(p1 - p0) >= beta || Math.abs(q1 - q0) >= beta) continue;
    const p2 = s[o - 3 * d], q2 = s[o + 2 * d], ap = Math.abs(p2 - p0) < beta, aq = Math.abs(q2 - q0) < beta;
    if (b < 4) {
      const t0 = TC0[b - 1][ia] << up, tc = t0 + (ap ? 1 : 0) + (aq ? 1 : 0), avg = (p0 + q0 + 1) >> 1;
      if (ap) s[o - 2 * d] = p1 + Math.max(-t0, Math.min(t0, (p2 + avg - 2 * p1) >> 1));
      if (aq) s[o + d] = q1 + Math.max(-t0, Math.min(t0, (q2 + avg - 2 * q1) >> 1));
      const delta = Math.max(-tc, Math.min(tc, ((q0 - p0) * 4 + (p1 - q1) + 4) >> 3));
      s[o - d] = clip(p0 + delta, max);
      s[o] = clip(q0 - delta, max);
    } else {
      const near = Math.abs(p0 - q0) < (alpha >> 2) + 2;
      if (near && ap) {
        s[o - d] = (p2 + 2 * p1 + 2 * p0 + 2 * q0 + q1 + 4) >> 3;
        s[o - 2 * d] = (p2 + p1 + p0 + q0 + 2) >> 2;
        s[o - 3 * d] = (2 * s[o - 4 * d] + 3 * p2 + p1 + p0 + q0 + 4) >> 3;
      } else s[o - d] = (2 * p1 + p0 + q1 + 2) >> 2;
      if (near && aq) {
        s[o] = (p1 + 2 * p0 + 2 * q0 + 2 * q1 + q2 + 4) >> 3;
        s[o + d] = (p0 + q0 + q1 + q2 + 2) >> 2;
        s[o + 2 * d] = (2 * s[o + 3 * d] + 3 * q2 + q1 + q0 + p0 + 4) >> 3;
      } else s[o] = (2 * q1 + q0 + p1 + 2) >> 2;
    }
  }
}

function filterChroma(s: Samples, o: number, d: number, a: number, ia: number, ib: number, bs: Uint8Array, up: number) {
  ia = ia < 0 ? 0 : ia > 51 ? 51 : ia;
  ib = ib < 0 ? 0 : ib > 51 ? 51 : ib;
  const alpha = ALPHA[ia] << up, beta = BETA[ib] << up, max = (256 << up) - 1;
  if (!alpha || !beta) return;
  for (let i = 0; i < 8; i++, o += a) {
    const b = bs[i >> 1];
    if (!b) continue;
    const p0 = s[o - d], p1 = s[o - 2 * d], q0 = s[o], q1 = s[o + d];
    if (Math.abs(p0 - q0) >= alpha || Math.abs(p1 - p0) >= beta || Math.abs(q1 - q0) >= beta) continue;
    if (b < 4) {
      const tc = (TC0[b - 1][ia] << up) + 1, delta = Math.max(-tc, Math.min(tc, ((q0 - p0) * 4 + (p1 - q1) + 4) >> 3));
      s[o - d] = clip(p0 + delta, max);
      s[o] = clip(q0 - delta, max);
    } else {
      s[o - d] = (2 * p1 + p0 + q1 + 2) >> 2;
      s[o] = (2 * q1 + q0 + p1 + 2) >> 2;
    }
  }
}

// ---- pictures ------------------------------------------------------------------

/** Reconstructs pictures on demand, decoding the references they need first. */
export class Reconstructor {
  private readonly cache = new Map<number, Planes>();
  private readonly full = new Map<number, Recon>();
  private readonly limit: number;

  constructor(readonly stream: Stream, budgetBytes = 384 << 20) {
    const s = stream.sps, frame = s ? s.mbW * s.mbH * (s.bitDepth > 8 ? 768 : 384) : 1;
    this.limit = Math.max(20, Math.floor(budgetBytes / frame));
  }

  /** How many pictures are kept. */
  get room(): number {
    return this.limit;
  }

  /** Pictures that must be reconstructed before `id` can be shown, in coding order, ending with `id`. */
  plan(id: number): number[] {
    const need = new Set<number>([id]), todo = [id];
    while (todo.length) {
      for (const s of this.stream.pics[todo.pop()!].slices) {
        for (const l of s.lists) {
          for (const r of l) {
            if (r >= 0 && !need.has(r) && !this.cache.has(r)) need.add(r), todo.push(r);
          }
        }
      }
    }
    return [...need].sort((a, b) => a - b);
  }

  /** The decoded picture. Reconstructs missing references on the way. */
  picture(id: number): Planes {
    const hit = this.cache.get(id);
    if (hit) return this.touch(id, hit);
    for (const i of this.plan(id)) this.build(i, false);
    return this.cache.get(id)!;
  }

  /** The decoded picture with its prediction and pre-deblocking samples. */
  detail(id: number): Recon {
    const hit = this.full.get(id);
    if (hit) return hit;
    for (const i of this.plan(id)) if (i !== id) this.build(i, false);
    const r = this.build(id, true);
    this.full.set(id, r);
    if (this.full.size > 6) this.full.delete(this.full.keys().next().value!);
    return r;
  }

  private touch(id: number, p: Planes): Planes {
    this.cache.delete(id);
    this.cache.set(id, p);
    return p;
  }

  private build(id: number, keep: boolean): Recon {
    const dec = this.stream.decode(id, { coefs: true }), out = new Planes(dec.pic.mbW * 16, dec.pic.mbH * 16, this.stream.sps!.bitDepth);
    const refOf = (r: number) => {
      const p = r >= 0 ? this.cache.get(r) : undefined;
      return p ? this.touch(r, p) : null;
    };
    const pr = new PictureRecon(dec.pic, dec, out, this.stream, refOf, keep);
    const pred = pr.run();
    // The coefficients are large and the picture stays cached for direct prediction.
    dec.pic.coef = null;
    const pre = keep ? out.copy() : null;
    pr.deblock();
    this.touch(id, out);
    while (this.cache.size > this.limit) this.cache.delete(this.cache.keys().next().value!);
    return { out, pred, pre };
  }
}

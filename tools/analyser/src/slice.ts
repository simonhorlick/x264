import { BitReader } from "./bitreader.ts";
import { Rbsp } from "./nal.ts";
import { Pps, Sps, Unsupported } from "./params.ts";

export const SLICE_P = 0, SLICE_B = 1, SLICE_I = 2;

export interface WeightTable {
  lumaDenom: number;
  chromaDenom: number;
  /** Per list, per ref: [lumaWeight, lumaOffset, cbWeight, cbOffset, crWeight, crOffset] or null. */
  w: (number[] | null)[][];
}

export interface SliceHeader {
  firstMb: number;
  type: number;
  ppsId: number;
  frameNum: number;
  idr: boolean;
  idrPicId: number;
  pocLsb: number;
  deltaPocBottom: number;
  directSpatial: boolean;
  numRefIdx: [number, number];
  /** Reference list modification ops per list: [idc, value]. */
  reorder: [number, number][][];
  weights: WeightTable | null;
  /** MMCO ops, or null for sliding window. */
  mmco: [number, number, number][] | null;
  cabacInitIdc: number;
  qp: number;
  deblockIdc: number;
  alphaOffset: number;
  betaOffset: number;
  /** Bits in the slice header. */
  bits: number;
}

export function parseSliceHeader(rb: Rbsp, nalType: number, refIdc: number, spsOf: (id: number) => Sps | undefined,
  ppsOf: (id: number) => Pps | undefined): { hdr: SliceHeader; sps: Sps; pps: Pps } {
  const r = new BitReader(rb.buf, rb.bytes * 8);
  const firstMb = r.ue();
  const st = r.ue() % 5;
  if (st > 2) throw new Unsupported("SP/SI slices");
  const ppsId = r.ue();
  const pps = ppsOf(ppsId);
  if (!pps) throw new Error(`slice refers to missing PPS ${ppsId}`);
  const sps = spsOf(pps.spsId);
  if (!sps) throw new Error(`PPS refers to missing SPS ${pps.spsId}`);
  if (sps.unsupported) throw new Unsupported(sps.unsupported);
  const frameNum = r.bits(sps.log2MaxFrameNum);
  const idr = nalType === 5;
  const idrPicId = idr ? r.ue() : 0;
  let pocLsb = 0, deltaPocBottom = 0;
  if (sps.pocType === 0) {
    pocLsb = r.bits(sps.log2MaxPocLsb);
    if (pps.bottomFieldPicOrder) deltaPocBottom = r.se();
  }
  if (pps.redundantPicCnt) r.ue();
  const directSpatial = st === SLICE_B ? !!r.bit() : false;
  const numRefIdx: [number, number] = [0, 0];
  if (st !== SLICE_I) {
    numRefIdx[0] = pps.numRefIdx[0];
    if (st === SLICE_B) numRefIdx[1] = pps.numRefIdx[1];
    if (r.bit()) {
      numRefIdx[0] = r.ue() + 1;
      if (st === SLICE_B) numRefIdx[1] = r.ue() + 1;
    }
  }
  const reorder: [number, number][][] = [[], []];
  for (let l = 0; l < (st === SLICE_I ? 0 : st === SLICE_B ? 2 : 1); l++) {
    if (r.bit()) {
      for (;;) {
        const idc = r.ue();
        if (idc === 3) break;
        if (idc > 3) throw new Error("bad modification_of_pic_nums_idc");
        reorder[l].push([idc, r.ue()]);
      }
    }
  }
  let weights: WeightTable | null = null;
  if ((pps.weightedPred && st === SLICE_P) || (pps.weightedBipredIdc === 1 && st === SLICE_B)) {
    weights = { lumaDenom: r.ue(), chromaDenom: r.ue(), w: [[], []] };
    for (let l = 0; l < (st === SLICE_B ? 2 : 1); l++) {
      for (let i = 0; i < numRefIdx[l]; i++) {
        let e: number[] | null = null;
        const dl = 1 << weights.lumaDenom, dc = 1 << weights.chromaDenom;
        if (r.bit()) e = [r.se(), r.se(), dc, 0, dc, 0];
        if (r.bit()) {
          e ??= [dl, 0, dc, 0, dc, 0];
          for (let j = 2; j < 6; j++) e[j] = r.se();
        }
        weights.w[l].push(e);
      }
    }
  }
  let mmco: [number, number, number][] | null = null;
  if (refIdc !== 0) {
    if (idr) {
      r.bit();
      if (r.bit()) throw new Unsupported("long-term reference pictures");
    } else if (r.bit()) {
      mmco = [];
      for (;;) {
        const op = r.ue();
        if (op === 0) break;
        const a = op === 1 || op === 3 || op === 2 ? r.ue() : 0;
        const b = op === 3 || op === 6 || op === 4 ? r.ue() : 0;
        mmco.push([op, a, b]);
      }
    }
  }
  const cabacInitIdc = pps.cabac && st !== SLICE_I ? r.ue() : 0;
  const qp = pps.picInitQp + r.se();
  let deblockIdc = 0, alphaOffset = 0, betaOffset = 0;
  if (pps.deblockingControl) {
    deblockIdc = r.ue();
    if (deblockIdc !== 1) {
      alphaOffset = r.se() * 2;
      betaOffset = r.se() * 2;
    }
  }
  return {
    hdr: {
      firstMb, type: st, ppsId, frameNum, idr, idrPicId, pocLsb, deltaPocBottom, directSpatial, numRefIdx,
      reorder, weights, mmco, cabacInitIdc, qp, deblockIdc, alphaOffset, betaOffset, bits: r.pos,
    },
    sps,
    pps,
  };
}

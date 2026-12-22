import { BitReader } from "./bitreader.ts";
import { Rbsp, stopBit } from "./nal.ts";
import { CQM_JVT_4x4_INTER, CQM_JVT_4x4_INTRA, CQM_JVT_8x8_INTER, CQM_JVT_8x8_INTRA } from "./tables.ts";

export class Unsupported extends Error {}

export interface Sps {
  id: number;
  profile: number;
  level: number;
  chromaFormat: number;
  /** Bits per sample, luma and chroma: 8 or 10. */
  bitDepth: number;
  lossless: boolean;
  /** Scaling lists in raster order: six 4x4 then two 8x8, or null for flat. */
  scaling: Uint8Array[] | null;
  log2MaxFrameNum: number;
  pocType: number;
  log2MaxPocLsb: number;
  numRefFrames: number;
  mbW: number;
  mbH: number;
  frameMbsOnly: boolean;
  direct8x8Inference: boolean;
  crop: [number, number, number, number];
  width: number;
  height: number;
  fps?: [number, number];
  /** Reason the stream cannot be analysed, if any. */
  unsupported?: string;
}

export interface Pps {
  id: number;
  spsId: number;
  cabac: boolean;
  bottomFieldPicOrder: boolean;
  numRefIdx: [number, number];
  weightedPred: boolean;
  weightedBipredIdc: number;
  picInitQp: number;
  chromaQpOffset: number;
  secondChromaQpOffset: number;
  deblockingControl: boolean;
  constrainedIntra: boolean;
  redundantPicCnt: boolean;
  transform8x8: boolean;
  /** Scaling lists in raster order, or null to use the SPS's. */
  scaling: Uint8Array[] | null;
}

export const ZIGZAG_4x4 = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15];
export const ZIGZAG_8x8 = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
  28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54,
  47, 55, 62, 63,
];
const FLAT_4x4 = new Uint8Array(16).fill(16), FLAT_8x8 = new Uint8Array(64).fill(16);
const JVT = [CQM_JVT_4x4_INTRA, CQM_JVT_4x4_INTRA, CQM_JVT_4x4_INTRA, CQM_JVT_4x4_INTER, CQM_JVT_4x4_INTER,
  CQM_JVT_4x4_INTER, CQM_JVT_8x8_INTRA, CQM_JVT_8x8_INTER];
export const FLAT_SCALING = [FLAT_4x4, FLAT_4x4, FLAT_4x4, FLAT_4x4, FLAT_4x4, FLAT_4x4, FLAT_8x8, FLAT_8x8];

/** One scaling list, returned in raster order, or null when the stream says to use the default. */
function scalingList(r: BitReader, size: number): Uint8Array | null {
  const out = new Uint8Array(size), zz = size === 16 ? ZIGZAG_4x4 : ZIGZAG_8x8;
  let last = 8, next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) {
      next = (last + r.se() + 256) % 256;
      if (j === 0 && next === 0) return null;
    }
    last = out[zz[j]] = next === 0 ? last : next;
  }
  return out;
}

/** Read `count` optional scaling lists. A list that is absent falls back to `fallback`, or to the list before it. */
function scalingMatrix(r: BitReader, count: number, fallback: Uint8Array[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < 8; i++) {
    if (i < count && r.bit()) out.push(scalingList(r, i < 6 ? 16 : 64) ?? JVT[i]);
    else out.push(i === 0 || i === 3 || i >= 6 ? fallback[i] : out[i - 1]);
  }
  return out;
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** Steps that the scale of quantizers extends below 0 (QpBdOffset): each bit of depth doubles the range twice over. */
export const qpOffset = (bitDepth: number) => 6 * (bitDepth - 8);

export function parseSps(rb: Rbsp): Sps {
  const r = new BitReader(rb.buf, rb.bytes * 8);
  const profile = r.bits(8);
  r.bits(8);
  const level = r.bits(8);
  const id = r.ue();
  let chromaFormat = 1, bitDepth = 8, lossless = false, bitDepthC = 8;
  let scaling: Uint8Array[] | null = null;
  if (HIGH_PROFILES.has(profile)) {
    chromaFormat = r.ue();
    if (chromaFormat === 3) r.bit();
    bitDepth = r.ue() + 8;
    bitDepthC = r.ue() + 8;
    lossless = !!r.bit();
    if (r.bit()) {
      if (chromaFormat === 3) throw new Unsupported("chroma format 4:4:4");
      scaling = scalingMatrix(r, 8, JVT);
    }
  }
  const log2MaxFrameNum = r.ue() + 4;
  const pocType = r.ue();
  let log2MaxPocLsb = 0;
  if (pocType === 0) log2MaxPocLsb = r.ue() + 4;
  else if (pocType === 1) {
    r.bit();
    r.se();
    r.se();
    for (let n = r.ue(); n > 0; n--) r.se();
  }
  const numRefFrames = r.ue();
  r.bit();
  const mbW = r.ue() + 1;
  const mapH = r.ue() + 1;
  const frameMbsOnly = !!r.bit();
  if (!frameMbsOnly) r.bit();
  const direct8x8Inference = !!r.bit();
  const crop: [number, number, number, number] = [0, 0, 0, 0];
  if (r.bit()) for (let i = 0; i < 4; i++) crop[i] = r.ue();
  const mbH = mapH * (frameMbsOnly ? 1 : 2);
  const sps: Sps = {
    id, profile, level, chromaFormat, bitDepth, lossless, scaling, log2MaxFrameNum, pocType,
    log2MaxPocLsb, numRefFrames, mbW, mbH, frameMbsOnly, direct8x8Inference, crop,
    width: mbW * 16 - 2 * (crop[0] + crop[1]),
    height: mbH * 16 - 2 * (crop[2] + crop[3]),
  };
  if (r.bit()) {
    // VUI, as far as timing
    if (r.bit() && r.bits(8) === 255) r.bits(32);
    if (r.bit()) r.bit();
    if (r.bit()) {
      r.bits(4);
      if (r.bit()) r.bits(24);
    }
    if (r.bit()) {
      r.ue();
      r.ue();
    }
    if (r.bit()) {
      const units = r.bits(32), scale = r.bits(32);
      if (units) sps.fps = [scale, units * 2];
    }
  }
  if (chromaFormat !== 1) sps.unsupported = `chroma format ${["4:0:0", "4:2:0", "4:2:2", "4:4:4"][chromaFormat]}`;
  else if (bitDepth !== bitDepthC) sps.unsupported = `${bitDepth}-bit luma with ${bitDepthC}-bit chroma`;
  else if (bitDepth !== 8 && bitDepth !== 10) sps.unsupported = `${bitDepth}-bit`;
  else if (!frameMbsOnly) sps.unsupported = "interlaced";
  else if (lossless) sps.unsupported = "lossless";
  else if (pocType === 1) sps.unsupported = "pic_order_cnt_type 1";
  return sps;
}

export function parsePps(rb: Rbsp, spsOf: (id: number) => Sps | undefined): Pps {
  const r = new BitReader(rb.buf, rb.bytes * 8);
  const id = r.ue(), spsId = r.ue();
  const cabac = !!r.bit();
  const bottomFieldPicOrder = !!r.bit();
  if (r.ue() !== 0) throw new Unsupported("slice groups");
  const numRefIdx: [number, number] = [r.ue() + 1, r.ue() + 1];
  const weightedPred = !!r.bit();
  const weightedBipredIdc = r.bits(2);
  const picInitQp = 26 + r.se();
  r.se();
  const chromaQpOffset = r.se();
  const deblockingControl = !!r.bit();
  const constrainedIntra = !!r.bit();
  const redundantPicCnt = !!r.bit();
  let transform8x8 = false, secondChromaQpOffset = chromaQpOffset;
  let scaling: Uint8Array[] | null = null;
  if (r.pos < stopBit(rb)) {
    transform8x8 = !!r.bit();
    // Absent lists fall back to the sequence's, or to the defaults if it has none.
    if (r.bit()) scaling = scalingMatrix(r, 6 + (transform8x8 ? 2 : 0), spsOf(spsId)?.scaling ?? JVT);
    secondChromaQpOffset = r.se();
  }
  return {
    id, spsId, cabac, bottomFieldPicOrder, numRefIdx, weightedPred, weightedBipredIdc, picInitQp,
    chromaQpOffset, secondChromaQpOffset, deblockingControl, constrainedIntra, redundantPicCnt,
    transform8x8, scaling,
  };
}

export interface X264Info {
  core: number;
  version: string;
  options: Record<string, string>;
  raw: string;
}

const X264_UUID = [0xdc, 0x45, 0xe9, 0xbd, 0xe6, 0xd9, 0x48, 0xb7, 0x96, 0x2c, 0xd8, 0x20, 0xd9, 0x23, 0xee, 0xef];

/** Find x264's version and settings SEI, if the NAL carries one. */
export function parseSeiX264(rb: Rbsp): X264Info | null {
  const b = rb.buf;
  let p = 0;
  while (p + 2 < rb.bytes) {
    let type = 0, size = 0;
    while (b[p] === 0xff) type += 255, p++;
    type += b[p++];
    while (b[p] === 0xff) size += 255, p++;
    size += b[p++];
    if (type === 5 && size > 16 && X264_UUID.every((v, i) => b[p + i] === v)) {
      let end = p + size;
      while (end > p + 16 && b[end - 1] === 0) end--;
      const raw = new TextDecoder().decode(b.subarray(p + 16, end));
      const m = /core (\d+)(?: ([^\s-]\S*))?/.exec(raw);
      const options: Record<string, string> = {};
      const oi = raw.indexOf("options: ");
      if (oi >= 0) {
        for (const kv of raw.slice(oi + 9).trim().split(/\s+/)) {
          const e = kv.indexOf("=");
          if (e > 0) options[kv.slice(0, e)] = kv.slice(e + 1);
          else options[kv] = "";
        }
      }
      return { core: m ? +m[1] : 0, version: m?.[2] ?? "", options, raw };
    }
    p += size;
  }
  return null;
}

import { BitReader } from "./bitreader.ts";
import { Rbsp, stopBit } from "./nal.ts";

export class Unsupported extends Error {}

export interface Sps {
  id: number;
  profile: number;
  level: number;
  chromaFormat: number;
  bitDepth: number;
  lossless: boolean;
  scalingMatrix: boolean;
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
  scalingMatrix: boolean;
}

function skipScalingList(r: BitReader, size: number) {
  let last = 8, next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + r.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

export function parseSps(rb: Rbsp): Sps {
  const r = new BitReader(rb.buf, rb.bytes * 8);
  const profile = r.bits(8);
  r.bits(8);
  const level = r.bits(8);
  const id = r.ue();
  let chromaFormat = 1, bitDepth = 8, lossless = false, scalingMatrix = false, bitDepthC = 8;
  if (HIGH_PROFILES.has(profile)) {
    chromaFormat = r.ue();
    if (chromaFormat === 3) r.bit();
    bitDepth = r.ue() + 8;
    bitDepthC = r.ue() + 8;
    lossless = !!r.bit();
    scalingMatrix = !!r.bit();
    if (scalingMatrix) {
      for (let i = 0; i < (chromaFormat !== 3 ? 8 : 12); i++) {
        if (r.bit()) skipScalingList(r, i < 6 ? 16 : 64);
      }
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
    id, profile, level, chromaFormat, bitDepth, lossless, scalingMatrix, log2MaxFrameNum, pocType,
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
  else if (bitDepth !== 8 || bitDepthC !== 8) sps.unsupported = `${bitDepth}-bit`;
  else if (!frameMbsOnly) sps.unsupported = "interlaced";
  else if (lossless) sps.unsupported = "lossless";
  else if (pocType === 1) sps.unsupported = "pic_order_cnt_type 1";
  return sps;
}

export function parsePps(rb: Rbsp): Pps {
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
  let transform8x8 = false, scalingMatrix = false, secondChromaQpOffset = chromaQpOffset;
  if (r.pos < stopBit(rb)) {
    transform8x8 = !!r.bit();
    scalingMatrix = !!r.bit();
    if (scalingMatrix) {
      for (let i = 0; i < 6 + (transform8x8 ? 2 : 0); i++) {
        if (r.bit()) skipScalingList(r, i < 6 ? 16 : 64);
      }
    }
    secondChromaQpOffset = r.se();
  }
  return {
    id, spsId, cabac, bottomFieldPicOrder, numRefIdx, weightedPred, weightedBipredIdc, picInitQp,
    chromaQpOffset, secondChromaQpOffset, deblockingControl, constrainedIntra, redundantPicCnt,
    transform8x8, scalingMatrix,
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
      const m = /core (\d+)(?: (\S+))?/.exec(raw);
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

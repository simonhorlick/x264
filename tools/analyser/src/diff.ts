// Compares the decisions of two encodes of the same clip, macroblock by macroblock.
import { eachBlock, isIntra, isSkip } from "./blocks.ts";
import { COEF_PER_MB, I_16x16, I_4x4, I_8x8, I_PCM, B_DIRECT, Pic } from "./pic.ts";
import type { Decoded, SliceInfo, Stream } from "./stream.ts";
import { mbBits } from "./summary.ts";

/**
 * How two macroblocks differ, by the first thing that does. "Inherited" means the coded
 * decisions are the same, but a skip or direct vector came out different because of the neighbours.
 */
export const DIFF_KINDS = ["same", "type", "partition", "prediction", "residual", "inherited"] as const;
export const DIFF_LABELS: Record<typeof DIFF_KINDS[number], string> = {
  same: "Same", type: "Type", partition: "Partition", prediction: "Prediction", residual: "Residual", inherited: "Inherited vector",
};
/** Words of signature per macroblock, one for each kind of difference. */
export const SIG_WORDS = 5;

/** Add a value to a hash. The hash has to be mixed already: the first of two small values goes in with mix(1, v). */
const mix = (h: number, v: number) => {
  h = Math.imul(h ^ v, 0x9e3779b1);
  return h ^ h >>> 15;
};
/** Hash of a value at a position, to be summed in any order. */
const at = (i: number, v: number) => mix(mix(0x5bd1e995, i), v);

/** What a reference index stands for in terms both streams share: a displayed picture and its weights. */
function refKeys(s: SliceInfo, displayOf: (id: number) => number): number[][] {
  return s.lists.map((list, l) => list.map((id, i) => {
    let k = mix(1, id < 0 ? -1 : displayOf(id));
    const w = s.hdr.weights, e = w?.w[l]?.[i];
    if (e) for (const v of [w.lumaDenom, w.chromaDenom, ...e]) k = mix(k, v);
    return k;
  }));
}

/**
 * Condense each macroblock of a picture to one hash per kind of difference. Equal decisions give
 * equal words, whichever stream or entropy coder they come from. The picture must have been
 * decoded with its coefficients.
 */
export function signature(dec: Decoded, displayOf: (id: number) => number): Uint32Array {
  const { pic, info } = dec, coef = pic.coef;
  if (!coef) throw new Error("signature needs coefficients");
  const out = new Uint32Array(pic.n * SIG_WORDS), keys = info.slices.map((s) => refKeys(s, displayOf));
  for (let mb = 0; mb < pic.n; mb++) {
    const c = pic.cls[mb], o = mb * SIG_WORDS;
    const kind = c === I_PCM ? 4 : isIntra(c) ? 3 : isSkip(c) ? 0 : c === B_DIRECT ? 1 : 2;
    out[o] = kind;
    let part = 0, pred = 0, res = 0, derived = 0;
    if (kind === 3) {
      part = c + 1;
      pred = mix(1, pic.chromaMode[mb]);
      if (c === I_16x16) pred = mix(pred, pic.i16Mode[mb]);
      else for (let i = 0; i < 16; i++) pred = mix(pred, pic.ipred[mb * 16 + i]);
    } else if (kind < 3) {
      const key = keys[pic.sliceId[mb]];
      eachBlock(pic, mb, (x, y, w, h, der) => {
        // The size of a direct block is not a decision: count it by its 4x4 blocks.
        if (!der) part = mix(part, x | y << 4 | w << 8 | h << 12);
        for (let l = 0; l < 2; l++) {
          const r = pic.ref[mb * 8 + l * 4 + (y >> 1) * 2 + (x >> 1)];
          if (r < 0) continue;
          const m = mb * 64 + l * 32 + (y * 4 + x) * 2;
          const v = mix(mix(l + 1, key[l][r]), pic.mv[m] << 16 | pic.mv[m + 1] & 0xffff);
          if (!der) pred = mix(mix(pred, x | y << 4), v);
          else for (let i = 0; i < w * h; i++) derived = derived + at((y + ((i / w) | 0)) * 4 + x + i % w, v) | 0;
        }
      });
    }
    if (kind === 4) {
      const p = pic.pcm?.get(mb);
      if (p) for (let i = 0; i < p.length; i++) res = res + at(i, p[i]) | 0;
    } else if (pic.cbp[mb] || c === I_16x16) {
      const t8 = pic.t8[mb] && c !== I_4x4 && c !== I_16x16 || c === I_8x8, cavlc = !info.slices[pic.sliceId[mb]].pps.cabac;
      res = mix(mix(1, pic.cbp[mb] | (t8 ? 64 : 0)), pic.qp[mb]);
      for (let i = 0, b = mb * COEF_PER_MB; i < COEF_PER_MB; i++) {
        const v = coef[b + i];
        // CAVLC deals the coefficients of an 8x8 transform out to four blocks.
        if (v) res = res + at(cavlc && t8 && i < 256 ? i & 192 | (i & 15) << 2 | i >> 4 & 3 : i, v) | 0;
      }
    }
    out[o + 1] = part, out[o + 2] = pred, out[o + 3] = res, out[o + 4] = derived;
  }
  return out;
}

export interface FrameDiff {
  /** Index into DIFF_KINDS per macroblock. */
  kinds: Uint8Array;
  /** Macroblocks of each kind. */
  counts: number[];
}

export function compareSignatures(a: Uint32Array, b: Uint32Array): FrameDiff {
  const n = a.length / SIG_WORDS, kinds = new Uint8Array(n), counts = DIFF_KINDS.map(() => 0);
  for (let mb = 0; mb < n; mb++) {
    let k = 0;
    for (let i = 0; i < SIG_WORDS && !k; i++) if (a[mb * SIG_WORDS + i] !== b[mb * SIG_WORDS + i]) k = i + 1;
    kinds[mb] = k;
    counts[k]++;
  }
  return { kinds, counts };
}

export interface OptionDiff {
  name: string;
  a: string | undefined;
  b: string | undefined;
}

/** x264 settings that are not the same in both streams. */
export function diffOptions(a: Record<string, string>, b: Record<string, string>): OptionDiff[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).map((k) => ({ name: k, a: a[k], b: b[k] }));
}

/** Why two streams cannot be compared, or null. */
export function incomparable(a: Pick<Stream, "sps">, b: Pick<Stream, "sps">): string | null {
  if (!a.sps || !b.sps) return "a stream has no sequence parameter set";
  if (a.sps.mbW !== b.sps.mbW || a.sps.mbH !== b.sps.mbH) {
    return `the pictures are ${a.sps.width}x${a.sps.height} and ${b.sps.width}x${b.sps.height}`;
  }
  return null;
}

/** Bits of each macroblock of `b` minus those of `a`. */
export function bitDeltas(a: Pic, b: Pic): Float32Array {
  return Float32Array.from({ length: a.n }, (_, mb) => mbBits(b, mb) - mbBits(a, mb));
}

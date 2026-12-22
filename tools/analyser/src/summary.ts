import { K, K_TOTAL_END, Pic } from "./pic.ts";
import { Decoded } from "./stream.ts";

/** Top-level cost groups, as charted. */
export const GROUPS = ["mode", "intra", "ref", "mvd", "cbp_qp", "residual", "overhead"] as const;
export type Group = typeof GROUPS[number];

/** Cost group of each ledger column, as an index into GROUPS. */
export const GROUP_OF = new Uint8Array(K.N);
for (const k of [K.INTRA_MODE, K.INTRA_CHROMA]) GROUP_OF[k] = 1;
GROUP_OF[K.REF_IDX] = 2;
GROUP_OF[K.MVD] = 3;
for (const k of [K.CBP, K.QP_DELTA]) GROUP_OF[k] = 4;
for (const k of [K.LUMA_DC, K.LUMA_AC, K.LUMA_4x4, K.LUMA_8x8, K.CHROMA_DC, K.CHROMA_AC, K.PCM]) GROUP_OF[k] = 5;

export interface FrameSummary {
  id: number;
  display: number;
  type: string;
  poc: number;
  bytes: number;
  qp: number;
  intra: number;
  inter: number;
  skip: number;
  /** Bits per group; they sum to bytes * 8 when the parse is right. */
  bits: Record<Group, number>;
  /** Bits per ledger column, summed over the frame. */
  columns: number[];
  /** Bits not accounted for. */
  residue: number;
  /** Every slice ended exactly on its stop bit. */
  closed: boolean;
}

/** Bits of a macroblock. Works on a picture that lost its methods to structured cloning. */
export function mbBits(pic: Pic, mb: number): number {
  let s = 0;
  for (let k = 0, b = mb * K.N; k < K_TOTAL_END; k++) s += pic.ledger[b + k];
  return s;
}

export function groupBits(pic: Pic, mb: number): number[] {
  const out = [0, 0, 0, 0, 0, 0];
  for (let k = 0, b = mb * K.N; k < K_TOTAL_END; k++) out[GROUP_OF[k]] += pic.ledger[b + k];
  return out;
}

export function summarise(dec: Decoded): FrameSummary {
  const { pic, info } = dec;
  const columns = new Array<number>(K.N).fill(0);
  let qp = 0, intra = 0, inter = 0, skip = 0;
  for (let mb = 0; mb < pic.n; mb++) {
    for (let k = 0, b = mb * K.N; k < K.N; k++) columns[k] += pic.ledger[b + k];
    const c = pic.cls[mb];
    qp += pic.qp[mb];
    if (c <= 3) intra++;
    else if (c === 6 || c === 18) skip++;
    else inter++;
  }
  const g = [0, 0, 0, 0, 0, 0];
  for (let k = 0; k < K_TOTAL_END; k++) g[GROUP_OF[k]] += columns[k];
  // Rescale the single-precision column sums to the exact double-precision total.
  const sum = g.reduce((a, b) => a + b, 0), scale = sum ? dec.mbBits / sum : 1;
  const overhead = Object.values(dec.overhead).reduce((a, b) => a + b, 0);
  return {
    id: info.id, display: info.display, type: info.type, poc: info.poc, bytes: info.bytes, qp: qp / pic.n, intra, inter, skip,
    bits: { mode: g[0] * scale, intra: g[1] * scale, ref: g[2] * scale, mvd: g[3] * scale, cbp_qp: g[4] * scale, residual: g[5] * scale, overhead },
    columns,
    residue: dec.residue,
    closed: dec.slices.every((s) => s.closed),
  };
}

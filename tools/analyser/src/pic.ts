/** Samples: bytes at 8 bits, words above. */
export type Samples = Uint8Array | Uint16Array;
export const newSamples = (n: number, depth: number): Samples => depth > 8 ? new Uint16Array(n) : new Uint8Array(n);

/** Macroblock classes, numbered as x264's mb_class_e. */
export const I_4x4 = 0, I_8x8 = 1, I_16x16 = 2, I_PCM = 3, P_L0 = 4, P_8x8 = 5, P_SKIP = 6, B_DIRECT = 7,
  B_L0_L0 = 8, B_BI_BI = 16, B_8x8 = 17, B_SKIP = 18, MB_NONE = 255;

/** Partition shapes, numbered as x264's mb_partition_e. */
export const D_8x8 = 13, D_16x8 = 14, D_8x16 = 15, D_16x16 = 16, D_DIRECT_8x8 = 12;

export const CLASS_NAMES = ["I4x4", "I8x8", "I16x16", "I_PCM", "P_L0", "P_8x8", "P_Skip", "B_Direct", "B_L0_L0",
  "B_L0_L1", "B_L0_Bi", "B_L1_L0", "B_L1_L1", "B_L1_Bi", "B_Bi_L0", "B_Bi_L1", "B_Bi_Bi", "B_8x8", "B_Skip"];

/**
 * Bit ledger columns, per macroblock.
 * Columns up to PCM partition the macroblock's bits. The E_ columns split the
 * residual a second way, by element kind instead of block category.
 */
export const K = {
  SKIP: 0, MB_TYPE: 1, SUB_MB_TYPE: 2, T8X8: 3, END: 4, INTRA_MODE: 5, INTRA_CHROMA: 6, REF_IDX: 7, MVD: 8, CBP: 9,
  QP_DELTA: 10, LUMA_DC: 11, LUMA_AC: 12, LUMA_4x4: 13, LUMA_8x8: 14, CHROMA_DC: 15, CHROMA_AC: 16, PCM: 17,
  E_CBF: 18, E_SIG: 19, E_LAST: 20, E_LEVEL: 21, E_SIGN: 22, E_TOKEN: 23, E_ZEROS: 24, E_RUN: 25, N: 26,
} as const;
export const K_TOTAL_END = 18;
export const K_NAMES = ["mb_skip", "mb_type", "sub_mb_type", "transform_size_8x8_flag", "end_of_slice_flag",
  "intra_pred_mode", "intra_chroma_pred_mode", "ref_idx", "mvd", "coded_block_pattern", "mb_qp_delta", "luma_dc",
  "luma_ac", "luma_4x4", "luma_8x8", "chroma_dc", "chroma_ac", "pcm", "coded_block_flag", "significant_coeff_flag",
  "last_significant_coeff_flag", "coeff_abs_level", "coeff_sign", "coeff_token", "total_zeros", "run_before"];

/** Coefficients kept per macroblock when requested: 16 luma blocks of 16 (or
 *  4 of 64), 2x4 chroma AC blocks of 16, 16 luma DC, 2x4 chroma DC. */
export const COEF_PER_MB = 416, COEF_CHROMA_AC = 256, COEF_LUMA_DC = 384, COEF_CHROMA_DC = 400;

/** One syntax element of a macroblock, recorded on request. */
export interface SyntaxElement {
  kind: number;
  /** Residual element kind (an E_ column), or -1. */
  elem: number;
  name: string;
  /** Block it belongs to, empty for the whole macroblock. */
  at: string;
  value: number;
  bins: number;
  bits: number;
}

/** Everything parsed from one coded picture, as flat per-macroblock arrays. */
export class Pic {
  readonly n: number;
  /** Index into the picture's slices, -1 until decoded. */
  readonly sliceId: Int32Array;
  readonly cls: Uint8Array;
  /** Partition shape (D_ value) for inter macroblocks. */
  readonly part: Uint8Array;
  /** x264 sub-partition codes, four per macroblock. */
  readonly sub: Uint8Array;
  readonly t8: Uint8Array;
  /** Luma CBP in bits 0-3, chroma CBP in bits 4-5. */
  readonly cbp: Uint8Array;
  /** Coded block flags: luma 4x4 raster in bits 0-15, Cb AC 16-19, Cr AC 20-23, luma DC 24, Cb DC 25, Cr DC 26. */
  readonly cbf: Uint32Array;
  /** Luma QP on the scale of the standard, where 51 is the coarsest at any depth and 10 bits go down to -12. */
  readonly qp: Int8Array;
  readonly chromaMode: Uint8Array;
  readonly i16Mode: Uint8Array;
  /** Intra 4x4/8x8 modes per 4x4 block in raster order, -1 when not coded that way. */
  readonly ipred: Int8Array;
  /** Reference index per list and 8x8 block: [mb*8 + list*4 + b8], -1 when unused. */
  readonly ref: Int8Array;
  /** Picture id behind each reference index, same layout as `ref`. */
  readonly refPic: Int32Array;
  /** Bit per 8x8 block that was predicted by direct mode. */
  readonly direct: Uint8Array;
  /** Vectors in quarter pels: [mb*64 + list*32 + raster4x4*2 + component]. */
  readonly mv: Int16Array;
  /** Absolute vector differences, clipped to 127, same layout as `mv`. */
  readonly mvd: Uint8Array;
  /** Signed coded vector differences, same layout as `mv`. */
  readonly mvdS: Int16Array;
  /** Non-zero coefficient counts: 16 luma raster, 4 Cb, 4 Cr. */
  readonly nnz: Uint8Array;
  /** Bit per luma 4x4 block (raster) whose transform block has coefficients; an 8x8 transform sets all four. */
  readonly nz: Uint16Array;
  /** Samples of I_PCM macroblocks: 256 luma, 64 Cb, 64 Cr. */
  pcm: Map<number, Samples> | null = null;
  readonly ledger: Float32Array;
  /** x264 RDO model cost per macroblock, in bits. CABAC only. */
  readonly model: Float32Array;
  coef: Int16Array | Int32Array | null = null;
  detail: Map<number, SyntaxElement[]> | null = null;

  constructor(readonly id: number, readonly mbW: number, readonly mbH: number) {
    const n = this.n = mbW * mbH;
    this.sliceId = new Int32Array(n).fill(-1);
    this.cls = new Uint8Array(n).fill(MB_NONE);
    this.part = new Uint8Array(n);
    this.sub = new Uint8Array(n * 4);
    this.t8 = new Uint8Array(n);
    this.cbp = new Uint8Array(n);
    this.cbf = new Uint32Array(n);
    this.qp = new Int8Array(n);
    this.chromaMode = new Uint8Array(n);
    this.i16Mode = new Uint8Array(n);
    this.ipred = new Int8Array(n * 16).fill(-1);
    this.ref = new Int8Array(n * 8).fill(-1);
    this.refPic = new Int32Array(n * 8).fill(-1);
    this.direct = new Uint8Array(n);
    this.mv = new Int16Array(n * 64);
    this.mvd = new Uint8Array(n * 64);
    this.mvdS = new Int16Array(n * 64);
    this.nnz = new Uint8Array(n * 24);
    this.nz = new Uint16Array(n);
    this.ledger = new Float32Array(n * K.N);
    this.model = new Float32Array(n);
  }
}

import { BitReader } from "./bitreader.ts";
import { CABAC_CTX_COUNT, CABAC_ENTROPY_F8, CABAC_INIT, CABAC_RANGE_LPS, CABAC_TRANSITION } from "./tables.ts";

const LOG2 = new Float64Array(512);
for (let i = 1; i < 512; i++) LOG2[i] = Math.log2(i);

/** Bits an arithmetic-coded segment takes beyond the sum of its bin costs:
 *  the decoder reads 9 bits up front and the range ends at 2 out of 510. */
export const CABAC_SEGMENT_OVERHEAD = 9 - Math.log2(255);

/**
 * CABAC decoder that prices every bin.
 *
 * `cost` is the exact information content of the bins decoded so far, in
 * bits: each bin adds log2(range before / sub-range chosen). `model` is what
 * x264's RDO would charge for the same bins from its state-only table, in
 * 1/256 bit.
 */
export class Cabac {
  readonly state = new Uint8Array(CABAC_CTX_COUNT);
  private range = 0;
  private offset = 0;
  private r!: BitReader;
  cost = 0;
  model = 0;
  bins = 0;

  initContexts(isI: boolean, initIdc: number, qp: number) {
    const base = (isI ? 0 : initIdc + 1) * CABAC_CTX_COUNT * 2;
    const q = Math.max(0, Math.min(51, qp));
    for (let i = 0; i < CABAC_CTX_COUNT; i++) {
      const s = Math.max(1, Math.min(126, ((CABAC_INIT[base + i * 2] * q) >> 4) + CABAC_INIT[base + i * 2 + 1]));
      this.state[i] = (Math.min(s, 127 - s) << 1) | (s >> 6);
    }
  }

  /** Start an arithmetic-coded segment at the reader's current position. */
  start(r: BitReader) {
    this.r = r;
    this.range = 510;
    this.offset = r.bits(9);
  }

  decision(ctx: number): number {
    const s = this.state[ctx];
    const r0 = this.range;
    const lps = CABAC_RANGE_LPS[((s >> 1) << 2) + (r0 >> 6) - 4];
    let r = r0 - lps, bin = s & 1;
    if (this.offset >= r) {
      this.offset -= r;
      r = lps;
      bin ^= 1;
    }
    this.state[ctx] = CABAC_TRANSITION[s * 2 + bin];
    this.cost += LOG2[r0] - LOG2[r];
    this.model += CABAC_ENTROPY_F8[s ^ bin];
    this.bins++;
    if (r < 256) {
      const sh = Math.clz32(r) - 23;
      r <<= sh;
      this.offset = (this.offset << sh) | this.r.bits(sh);
    }
    this.range = r;
    return bin;
  }

  bypass(): number {
    this.offset = (this.offset << 1) | this.r.bit();
    this.cost += 1;
    this.model += 256;
    this.bins++;
    if (this.offset >= this.range) {
      this.offset -= this.range;
      return 1;
    }
    return 0;
  }

  /** Terminate bin. After a 1 the segment is over; the last bit read was its final bit. */
  terminate(): number {
    const r0 = this.range;
    let r = r0 - 2;
    this.bins++;
    this.model += 7;
    if (this.offset >= r) {
      this.cost += LOG2[r0] - 1;
      return 1;
    }
    this.cost += LOG2[r0] - LOG2[r];
    if (r < 256) {
      r <<= 1;
      this.offset = (this.offset << 1) | this.r.bit();
    }
    this.range = r;
    return 0;
  }
}

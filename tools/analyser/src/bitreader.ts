/** MSB-first bit reader over an RBSP buffer. The buffer must be padded with
 *  at least four zero bytes past its last valid byte. */
export class BitReader {
  pos = 0;
  constructor(readonly buf: Uint8Array, readonly end: number) {}

  bit(): number {
    const p = this.pos++;
    return (this.buf[p >> 3] >> (7 - (p & 7))) & 1;
  }

  /** Next n bits (1..25) without consuming them. */
  peek(n: number): number {
    const i = this.pos >> 3, b = this.buf;
    const v = (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
    return (v << (this.pos & 7)) >>> (32 - n);
  }

  bits(n: number): number {
    if (n === 0) return 0;
    if (n <= 25) {
      const v = this.peek(n);
      this.pos += n;
      return v;
    }
    const hi = this.bits(n - 16);
    return hi * 65536 + this.bits(16);
  }

  ue(): number {
    let z = 0;
    while (!this.bit()) {
      if (++z > 32) throw new Error("bad exp-golomb code");
    }
    return z ? 2 ** z - 1 + this.bits(z) : 0;
  }

  se(): number {
    const k = this.ue();
    return k & 1 ? (k + 1) >> 1 : -(k >> 1);
  }

  get aligned(): boolean {
    return (this.pos & 7) === 0;
  }
}

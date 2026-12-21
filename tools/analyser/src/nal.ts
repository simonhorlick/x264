export interface Nal {
  index: number;
  /** First byte owned by this NAL: leading zero bytes and start code. */
  offset: number;
  /** Bytes owned, up to the next NAL's offset. The sizes sum to the file size. */
  size: number;
  /** Offset of the NAL header byte. */
  payload: number;
  /** One past the last payload byte. */
  payloadEnd: number;
  type: number;
  refIdc: number;
}

export interface Rbsp {
  buf: Uint8Array;
  /** RBSP length in bytes, header byte excluded. */
  bytes: number;
  /** Emulation prevention bytes removed. */
  epb: number;
}

/** Split an Annex B byte stream into NAL units. */
export function splitAnnexB(d: Uint8Array): Nal[] {
  const nals: Nal[] = [];
  const n = d.length;
  let i = 0, prevEnd = 0;
  const starts: number[] = [];
  while (i + 2 < n) {
    if (d[i + 2] > 1) i += 3;
    else if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
      starts.push(i);
      i += 3;
    } else i++;
  }
  for (let k = 0; k < starts.length; k++) {
    const payload = starts[k] + 3;
    let end = k + 1 < starts.length ? starts[k + 1] : n;
    while (end > payload && d[end - 1] === 0) end--;
    if (end <= payload) continue;
    nals.push({
      index: nals.length,
      offset: prevEnd,
      size: 0,
      payload,
      payloadEnd: end,
      type: d[payload] & 31,
      refIdc: (d[payload] >> 5) & 3,
    });
    prevEnd = end;
  }
  for (let k = 0; k < nals.length; k++) {
    nals[k].size = (k + 1 < nals.length ? nals[k + 1].offset : n) - nals[k].offset;
  }
  return nals;
}

/** Remove emulation prevention bytes. `limit` bounds the RBSP bytes produced. */
export function unescape(d: Uint8Array, nal: Nal, limit = Infinity): Rbsp {
  const src = nal.payload + 1, end = nal.payloadEnd;
  const cap = Math.min(end - src, limit);
  const buf = new Uint8Array(cap + 4);
  let o = 0, zeros = 0, epb = 0;
  for (let i = src; i < end && o < cap; i++) {
    const b = d[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      epb++;
      continue;
    }
    zeros = b === 0 ? zeros + 1 : 0;
    buf[o++] = b;
  }
  return { buf, bytes: o, epb };
}

/** Bit position of the rbsp_stop_one_bit, or -1 if the RBSP is all zero. */
export function stopBit(r: Rbsp): number {
  let i = r.bytes - 1;
  while (i >= 0 && r.buf[i] === 0) i--;
  if (i < 0) return -1;
  const b = r.buf[i];
  let k = 0;
  while (!((b >> k) & 1)) k++;
  return i * 8 + 7 - k;
}

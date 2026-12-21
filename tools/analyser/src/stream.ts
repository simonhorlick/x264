import { BitReader } from "./bitreader.ts";
import { Nal, splitAnnexB, stopBit, unescape } from "./nal.ts";
import { parsePps, parseSeiX264, parseSps, Pps, Sps, Unsupported, X264Info } from "./params.ts";
import { Pic } from "./pic.ts";
import { parseSliceHeader, SLICE_B, SLICE_I, SLICE_P, SliceHeader } from "./slice.ts";
import { SliceData, SliceResult } from "./slicedata.ts";

export interface SliceInfo {
  nal: Nal;
  hdr: SliceHeader;
  sps: Sps;
  pps: Pps;
  /** Picture ids behind each reference index, after reordering. */
  lists: [number[], number[]];
}

/** One coded picture, known from headers alone. */
export interface PicInfo {
  /** Position in coding order. */
  id: number;
  /** Position in output order. */
  display: number;
  nals: Nal[];
  slices: SliceInfo[];
  idr: boolean;
  /** Counts IDR pictures up to and including this one. */
  idrPeriod: number;
  ref: boolean;
  frameNum: number;
  poc: number;
  /** I, i (non-IDR), P, B (referenced), b. */
  type: string;
  /** Bytes owned by the picture's NAL units, start codes included. */
  bytes: number;
  sps: Sps;
}

/** Bits of a picture that belong to no macroblock, by cause. */
export interface Overhead {
  startCodes: number;
  nalHeaders: number;
  parameterSets: number;
  sei: number;
  otherNals: number;
  sliceHeaders: number;
  cabacAlignment: number;
  cabacTermination: number;
  trailing: number;
  emulationPrevention: number;
}

export interface Decoded {
  info: PicInfo;
  pic: Pic;
  slices: SliceResult[];
  overhead: Overhead;
  /** Sum of macroblock bits. */
  mbBits: number;
  /** Bits unaccounted for after overhead and macroblocks. Zero when the parse is right. */
  residue: number;
}

interface DpbEntry {
  id: number;
  frameNum: number;
  poc: number;
}

export interface DecodeOptions {
  /** Macroblocks to record every syntax element for. */
  detail?: Set<number> | "all";
  /** Keep coefficients, which reconstruction needs. */
  coefs?: boolean;
}

export class Stream {
  readonly nals: Nal[];
  readonly pics: PicInfo[] = [];
  /** Picture ids in output order. */
  readonly order: number[] = [];
  x264: X264Info | null = null;
  sps: Sps | null = null;
  private readonly cache = new Map<number, Pic>();
  cacheSize = 24;

  constructor(readonly data: Uint8Array) {
    this.nals = splitAnnexB(data);
    this.index();
  }

  /** Headers only: group NAL units into pictures, work out types, order and reference lists. */
  private index() {
    const d = this.data;
    const spsMap = new Map<number, Sps>(), ppsMap = new Map<number, Pps>();
    let pending: Nal[] = [];
    let cur: PicInfo | null = null;
    let dpb: DpbEntry[] = [];
    let idrPeriod = 0;
    let prevPocMsb = 0, prevPocLsb = 0, prevFrameNum = 0, frameNumOffset = 0;

    const finish = () => {
      if (!cur) return;
      const p = cur, h = p.slices[0].hdr, sps = p.sps;
      p.bytes = p.nals.reduce((s, n) => s + n.size, 0);
      if (p.ref) {
        if (p.idr) dpb = [];
        else if (h.mmco) {
          for (const [op, a] of h.mmco) {
            if (op !== 1) throw new Unsupported(`memory management control operation ${op}`);
            const picNum = h.frameNum - (a + 1);
            const max = 1 << sps.log2MaxFrameNum;
            const i = dpb.findIndex((e) => (e.frameNum > h.frameNum ? e.frameNum - max : e.frameNum) === picNum);
            if (i >= 0) dpb.splice(i, 1);
          }
        } else if (dpb.length >= Math.max(sps.numRefFrames, 1)) {
          const max = 1 << sps.log2MaxFrameNum;
          let worst = 0, wv = Infinity;
          dpb.forEach((e, i) => {
            const w = e.frameNum > h.frameNum ? e.frameNum - max : e.frameNum;
            if (w < wv) wv = w, worst = i;
          });
          dpb.splice(worst, 1);
        }
        dpb.push({ id: p.id, frameNum: p.frameNum, poc: p.poc });
      }
      this.pics.push(p);
      cur = null;
    };

    for (const nal of this.nals) {
      const t = nal.type;
      if (t === 7) {
        const s = parseSps(unescape(d, nal));
        spsMap.set(s.id, s);
        this.sps ??= s;
        pending.push(nal);
      } else if (t === 8) {
        const p = parsePps(unescape(d, nal), (i) => spsMap.get(i));
        ppsMap.set(p.id, p);
        pending.push(nal);
      } else if (t === 6) {
        this.x264 ??= parseSeiX264(unescape(d, nal));
        pending.push(nal);
      } else if (t === 1 || t === 5) {
        const { hdr, sps, pps } = parseSliceHeader(unescape(d, nal, 256), t, nal.refIdc, (i) => spsMap.get(i), (i) => ppsMap.get(i));
        const prev = cur?.slices[0];
        const fresh = !cur || hdr.firstMb === 0 || prev!.hdr.frameNum !== hdr.frameNum || prev!.hdr.ppsId !== hdr.ppsId ||
          prev!.hdr.idr !== hdr.idr || prev!.hdr.pocLsb !== hdr.pocLsb || (prev!.nal.refIdc === 0) !== (nal.refIdc === 0);
        if (fresh) {
          finish();
          const idr = hdr.idr;
          if (idr) idrPeriod++;
          const maxFn = 1 << sps.log2MaxFrameNum;
          let poc: number;
          if (sps.pocType === 0) {
            const maxLsb = 1 << sps.log2MaxPocLsb;
            if (idr) prevPocMsb = prevPocLsb = 0;
            let msb = prevPocMsb;
            if (hdr.pocLsb < prevPocLsb && prevPocLsb - hdr.pocLsb >= maxLsb / 2) msb += maxLsb;
            else if (hdr.pocLsb > prevPocLsb && hdr.pocLsb - prevPocLsb > maxLsb / 2) msb -= maxLsb;
            poc = Math.min(msb + hdr.pocLsb, msb + hdr.pocLsb + hdr.deltaPocBottom);
            if (nal.refIdc) prevPocMsb = msb, prevPocLsb = hdr.pocLsb;
          } else {
            if (idr) frameNumOffset = 0;
            else if (prevFrameNum > hdr.frameNum) frameNumOffset += maxFn;
            poc = idr ? 0 : 2 * (frameNumOffset + hdr.frameNum) - (nal.refIdc ? 0 : 1);
          }
          prevFrameNum = hdr.frameNum;
          cur = {
            id: this.pics.length, display: 0, nals: pending, slices: [], idr, idrPeriod, ref: nal.refIdc !== 0,
            frameNum: hdr.frameNum, poc, type: "", bytes: 0, sps,
          };
          pending = [];
        }
        const p = cur!;
        p.nals.push(nal);
        p.slices.push({ nal, hdr, sps, pps, lists: refLists(hdr, p, dpb, 1 << sps.log2MaxFrameNum) });
      } else if (cur && (t === 12 || t === 10 || t === 11)) cur.nals.push(nal);
      else pending.push(nal);
    }
    finish();
    if (pending.length && this.pics.length) this.pics[this.pics.length - 1].nals.push(...pending);

    for (const p of this.pics) {
      p.bytes = p.nals.reduce((s, n) => s + n.size, 0);
      const types = p.slices.map((s) => s.hdr.type);
      p.type = types.includes(SLICE_B) ? (p.ref ? "B" : "b") : types.includes(SLICE_P) ? "P" : p.idr ? "I" : "i";
    }
    const order = this.pics.map((p) => p.id).sort((a, b) => {
      const pa = this.pics[a], pb = this.pics[b];
      return pa.idrPeriod - pb.idrPeriod || pa.poc - pb.poc;
    });
    order.forEach((id, i) => this.pics[id].display = i);
    this.order.push(...order);
  }

  /** Parse a picture's slice data. Co-located pictures are parsed on demand and cached. */
  decode(id: number, opts: DecodeOptions = {}): Decoded {
    const info = this.pics[id];
    const d = this.data;
    const sps = info.sps;
    const pic = new Pic(id, sps.mbW, sps.mbH);
    const oh: Overhead = {
      startCodes: 0, nalHeaders: 0, parameterSets: 0, sei: 0, otherNals: 0, sliceHeaders: 0, cabacAlignment: 0,
      cabacTermination: 0, trailing: 0, emulationPrevention: 0,
    };
    const results: SliceResult[] = [];
    let mbBits = 0, sliceIdx = 0;
    for (const nal of info.nals) {
      const body = (nal.payloadEnd - nal.payload - 1) * 8;
      oh.startCodes += (nal.payload - nal.offset) * 8;
      oh.trailing += (nal.offset + nal.size - nal.payloadEnd) * 8;
      oh.nalHeaders += 8;
      const si = info.slices.find((s) => s.nal === nal);
      if (!si) {
        if (nal.type === 7 || nal.type === 8) oh.parameterSets += body;
        else if (nal.type === 6) oh.sei += body;
        else oh.otherNals += body;
        continue;
      }
      const rb = unescape(d, nal);
      const end = stopBit(rb);
      const r = new BitReader(rb.buf, rb.bytes * 8);
      r.pos = si.hdr.bits;
      const h = si.hdr;
      const col = h.type === SLICE_B && si.lists[1][0] >= 0 ? this.picture(si.lists[1][0]) : null;
      const sd = new SliceData({
        pic, sliceIdx: sliceIdx++, sps: si.sps, pps: si.pps, hdr: h, lists: si.lists,
        pocs: [si.lists[0].map((i) => this.pics[i]?.poc ?? 0), si.lists[1].map((i) => this.pics[i]?.poc ?? 0)],
        poc: info.poc, col, detail: opts.detail ?? null, coefs: !!opts.coefs,
      }, r, end);
      const dataStart = r.pos;
      let res: SliceResult;
      try {
        res = sd.run();
      } catch (e) {
        // Keep what was parsed so a caller can see where it went wrong.
        (e as { partial?: Pic }).partial = pic;
        throw e;
      }
      results.push(res);
      mbBits += res.mbBits;
      oh.sliceHeaders += h.bits;
      oh.cabacAlignment += r.pos - dataStart - res.dataBits;
      oh.cabacTermination += res.terminationBits;
      oh.trailing += rb.bytes * 8 - r.pos;
      oh.emulationPrevention += rb.epb * 8;
    }
    const ohBits = Object.values(oh).reduce((a, b) => a + b, 0);
    const residue = info.bytes * 8 - ohBits - mbBits;
    this.cache.set(id, pic);
    if (this.cache.size > this.cacheSize) this.cache.delete(this.cache.keys().next().value!);
    return { info, pic, slices: results, overhead: oh, mbBits, residue };
  }

  private picture(id: number): Pic {
    const hit = this.cache.get(id);
    if (hit) return hit;
    return this.decode(id).pic;
  }
}

/** Build the reference lists of a slice from the reference pictures held at that point. */
function refLists(h: SliceHeader, cur: { frameNum: number; poc: number }, dpb: DpbEntry[], maxFrameNum: number): [number[], number[]] {
  if (h.type === SLICE_I) return [[], []];
  const picNum = (e: DpbEntry) => e.frameNum > cur.frameNum ? e.frameNum - maxFrameNum : e.frameNum;
  const lists: DpbEntry[][] = [];
  if (h.type === SLICE_P) lists.push([...dpb].sort((a, b) => picNum(b) - picNum(a)));
  else {
    const before = dpb.filter((e) => e.poc < cur.poc).sort((a, b) => b.poc - a.poc);
    const after = dpb.filter((e) => e.poc > cur.poc).sort((a, b) => a.poc - b.poc);
    const l0 = [...before, ...after], l1 = [...after, ...before];
    if (l1.length > 1 && l1.every((e, i) => e === l0[i])) [l1[0], l1[1]] = [l1[1], l1[0]];
    lists.push(l0, l1);
  }
  const out: [number[], number[]] = [[], []];
  lists.forEach((init, l) => {
    const n = h.numRefIdx[l];
    const list: (DpbEntry | undefined)[] = init.slice(0, n);
    while (list.length < n) list.push(undefined);
    let pred = cur.frameNum, idx = 0;
    for (const [idc, v] of h.reorder[l]) {
      if (idc === 2) throw new Unsupported("long-term reference pictures");
      if (idc === 0) {
        pred -= v + 1;
        if (pred < 0) pred += maxFrameNum;
      } else {
        pred += v + 1;
        if (pred >= maxFrameNum) pred -= maxFrameNum;
      }
      const want = pred > cur.frameNum ? pred - maxFrameNum : pred;
      const target = dpb.find((e) => picNum(e) === want);
      list.splice(idx, 0, target);
      idx++;
      let w = idx;
      for (let c = idx; c <= n; c++) {
        if (list[c] === undefined || list[c] !== target) list[w++] = list[c];
      }
      list.length = n;
    }
    out[l] = list.map((e) => e ? e.id : -1);
  });
  return out;
}

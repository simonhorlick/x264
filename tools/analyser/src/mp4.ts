// Puts a stream into an MP4 file as it is, for the browser's own player, which decodes in hardware.
import type { Stream } from "./stream.ts";

type Part = Uint8Array | number[];
const u16 = (v: number) => [v >> 8 & 255, v & 255], u32 = (v: number) => [v >>> 24, v >> 16 & 255, v >> 8 & 255, v & 255];
const text = (s: string) => [...s].map((c) => c.charCodeAt(0));

function join(parts: Part[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), o += p.length;
  return out;
}
const box = (type: string, ...parts: Part[]) => join([u32(8 + parts.reduce((n, p) => n + p.length, 0)), text(type), ...parts]);
const full = (type: string, version: number, flags: number, ...parts: Part[]) => box(type, [version, ...u32(flags).slice(1)], ...parts);
/** Many numbers, as a spread of that length would not fit on the stack. */
function words(v: number[]): Uint8Array {
  const out = new Uint8Array(v.length * 4), d = new DataView(out.buffer);
  v.forEach((x, i) => d.setUint32(i * 4, x));
  return out;
}
/** [count, value] for each run of equal values. */
const runs = (v: number[]) => v.reduce<number[]>((r, x) => (r.length && r[r.length - 1] === x ? r[r.length - 2]++ : r.push(1, x), r), []);

const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

/** Frame number `f` is shown from f / fps on. */
export function toMp4(s: Stream, [scale, step] = s.sps!.fps ?? [25, 1]): Uint8Array {
  const sps = s.sps!, d = s.data, n = s.pics.length;
  const sets = (type: number) => {
    const seen = new Map<string, Uint8Array>();
    for (const x of s.nals) if (x.type === type) seen.set(String(d.subarray(x.payload, x.payloadEnd)), d.subarray(x.payload, x.payloadEnd));
    return [...seen.values()];
  };
  const spss = sets(7), ppss = sets(8), top = spss[0];
  // Parameter sets are in the header. Delimiters, ends and filler have no place in MP4.
  const samples = s.pics.map((p) => join(p.nals.filter((x) => ![7, 8, 9, 10, 11, 12].includes(x.type)).flatMap((x) => [u32(x.payloadEnd - x.payload), d.subarray(x.payload, x.payloadEnd)])));
  // A picture cannot be shown before it is decoded, so all are shown that much later, and the edit list takes it back.
  const delay = Math.max(0, ...s.pics.map((p) => p.id - p.display)), length = n * step;

  const high = [100, 110, 122, 144].includes(sps.profile) ? [0xfc | sps.chromaFormat, 0xf8 | (sps.bitDepth - 8), 0xf8 | (sps.bitDepth - 8), 0] : [];
  const avcC = box("avcC", [1, top[1], top[2], top[3], 0xff, 0xe0 | spss.length], ...spss.flatMap((x) => [u16(x.length), x]), [ppss.length], ...ppss.flatMap((x) => [u16(x.length), x]), high);
  // The page converts colours like this, too, so that nothing changes when playing starts.
  const colr = box("colr", text("nclx"), u16(1), u16(1), u16(sps.mbH * 16 >= 720 ? 1 : 6), [0]);
  const avc1 = box("avc1", [0, 0, 0, 0, 0, 0], u16(1), new Uint8Array(16), u16(sps.width), u16(sps.height), u32(0x480000), u32(0x480000), u32(0), u16(1), new Uint8Array(32), u16(24), [255, 255], avcC, colr);
  const table = (offset: number) => box("stbl",
    full("stsd", 0, 0, u32(1), avc1),
    full("stts", 0, 0, u32(1), u32(n), u32(step)),
    full("ctts", 0, 0, ...((r) => [u32(r.length / 2), words(r)])(runs(s.pics.map((p) => (p.display + delay - p.id) * step)))),
    full("stss", 0, 0, ...((k) => [u32(k.length), words(k)])(s.pics.filter((p) => p.idr).map((p) => p.id + 1))),
    full("stsc", 0, 0, u32(1), u32(1), u32(n), u32(1)),
    full("stsz", 0, 0, u32(0), u32(n), words(samples.map((x) => x.length))),
    full("stco", 0, 0, u32(1), u32(offset)));
  const ftyp = box("ftyp", text("isom"), u32(512), text("isomavc1"));
  const moov = (offset: number) => box("moov",
    full("mvhd", 0, 0, u32(0), u32(0), u32(scale), u32(length), u32(0x10000), u16(0x100), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2)),
    box("trak",
      full("tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(length), new Uint8Array(16), MATRIX, u32(sps.width * 65536), u32(sps.height * 65536)),
      box("edts", full("elst", 0, 0, u32(1), u32(length), u32(delay * step), u32(0x10000))),
      box("mdia",
        full("mdhd", 0, 0, u32(0), u32(0), u32(scale), u32(length), u16(0x55c4), u16(0)),
        full("hdlr", 0, 0, u32(0), text("vide"), new Uint8Array(12), [0]),
        box("minf", full("vmhd", 0, 1, new Uint8Array(8)), box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))), table(offset)))));
  const head = ftyp.length + moov(0).length;
  return join([ftyp, moov(head + 8), u32(8 + samples.reduce((x, y) => x + y.length, 0)), text("mdat"), ...samples]);
}

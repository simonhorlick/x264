import { bitDeltas, compareSignatures, DIFF_KINDS, diffOptions, incomparable, signature } from "./diff.ts";
import { CLASS_NAMES } from "./pic.ts";
import { Reconstructor } from "./recon.ts";
import { Stream } from "./stream.ts";
import { frameSsd, psnr, Y4m } from "./y4m.ts";

const USAGE = `usage: diff <a.264> <b.264> [options]
  --source <file>    y4m the streams were encoded from, to compare quality
  --top <n>          list the n blocks whose cost changed most (default 10)
  --quiet            print totals only`;

function fail(msg: string): never {
  console.error(msg);
  Deno.exit(2);
}

const args = [...Deno.args];
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  return args.splice(i, 2)[1] ?? fail(`${name} needs a value`);
};
const quietAt = args.indexOf("--quiet"), quiet = quietAt >= 0;
if (quiet) args.splice(quietAt, 1);
const sourcePath = opt("--source"), top = Number(opt("--top") ?? 10);
if (args.length !== 2) fail(USAGE);

const [a, b] = args.map((p) => new Stream(Deno.readFileSync(p)));
const why = incomparable(a, b);
if (why) fail(`cannot compare: ${why}`);
const source = sourcePath ? new Y4m(Deno.readFileSync(sourcePath)) : null;
if (source && (source.width !== a.sps!.width || source.height !== a.sps!.height)) fail(`source is ${source.width}x${source.height}`);
const recon = source ? [new Reconstructor(a), new Reconstructor(b)] : [];

const kinds = DIFF_KINDS.slice(1), depths = [a, b].map((s) => s.sps!.bitDepth);
const frames = Math.min(a.pics.length, b.pics.length), n = a.sps!.mbW * a.sps!.mbH;
if (a.pics.length !== b.pics.length) console.log(`A has ${a.pics.length} frames and B ${b.pics.length}; comparing the first ${frames}`);
if (!quiet) {
  console.log("frame type".padEnd(12) + "bytes A".padStart(9) + "bytes B".padStart(9) + "B-A".padStart(8) +
    kinds.map((k) => k.padStart(11)).join("") + "differ".padStart(8) + (source ? "PSNR A".padStart(9) + "PSNR B".padStart(9) : ""));
}
const totals = DIFF_KINDS.map(() => 0), ssd = [0, 0], blocks: { d: number; f: number; mb: number; ca: number; cb: number }[] = [];
let first: { coded: number; f: number; mb: number; kind: number } | null = null;
for (let f = 0; f < frames; f++) {
  const da = a.decode(a.order[f], { coefs: true }), db = b.decode(b.order[f], { coefs: true });
  const { kinds: ks, counts } = compareSignatures(signature(da, (i) => a.pics[i].display), signature(db, (i) => b.pics[i].display));
  counts.forEach((c, i) => totals[i] += c);
  const mb = ks.findIndex((k) => k > 0);
  if (mb >= 0 && (!first || da.info.id < first.coded)) first = { coded: da.info.id, f, mb, kind: ks[mb] };
  bitDeltas(da.pic, db.pic).forEach((d, mb) => {
    if (d) blocks.push({ d, f, mb, ca: da.pic.cls[mb], cb: db.pic.cls[mb] });
  });
  blocks.sort((p, q) => Math.abs(q.d) - Math.abs(p.d));
  blocks.length = Math.min(blocks.length, top);
  let quality = "";
  if (source && f < source.count) {
    recon.forEach((r, i) => {
      const src = source.frame(f, depths[i])!;
      const [luma] = frameSsd(r.picture([a, b][i].order[f]), src, a.sps!);
      ssd[i] += luma;
      quality += psnr(luma, a.sps!.width * a.sps!.height, depths[i]).toFixed(3).padStart(9);
    });
  }
  if (!quiet) {
    const ta = da.info.type, tb = db.info.type;
    console.log(String(f).padEnd(6) + (ta === tb ? ta : `${ta}->${tb}`).padEnd(6) + String(da.info.bytes).padStart(9) + String(db.info.bytes).padStart(9) +
      String(db.info.bytes - da.info.bytes).padStart(8) + counts.slice(1).map((c) => String(c).padStart(11)).join("") +
      `${((n - counts[0]) / n * 100).toFixed(1)}%`.padStart(8) + quality);
  }
}

const [ba, bb] = [a, b].map((s) => s.order.slice(0, frames).reduce((t, i) => t + s.pics[i].bytes, 0));
console.log(`\ntotal ${ba} and ${bb} bytes, ${bb >= ba ? "+" : ""}${((bb / ba - 1) * 100).toFixed(2)}%` +
  (source ? `; luma PSNR ${ssd.map((s, i) => psnr(s, a.sps!.width * a.sps!.height * frames, depths[i]).toFixed(3)).join(" and ")}` : ""));
console.log(`blocks: ${DIFF_KINDS.map((k, i) => `${k} ${(totals[i] / (n * frames) * 100).toFixed(2)}%`).join(", ")}`);
if (first) {
  const x = first.mb % a.sps!.mbW, y = (first.mb / a.sps!.mbW) | 0;
  console.log(`first difference in coding order: frame ${first.f} (coded ${first.coded}) block ${x},${y}, ${DIFF_KINDS[first.kind]}`);
}
if (depths[0] !== depths[1]) console.log(`setting bit depth: ${depths[0]} -> ${depths[1]}`);
if (a.x264 && b.x264) {
  for (const o of diffOptions(a.x264.options, b.x264.options)) console.log(`setting ${o.name}: ${o.a ?? "not set"} -> ${o.b ?? "not set"}`);
}
for (const t of blocks) {
  console.log(`frame ${t.f} block ${t.mb % a.sps!.mbW},${(t.mb / a.sps!.mbW) | 0}: ${t.d > 0 ? "+" : ""}${t.d.toFixed(1)} bits, ` +
    (t.ca === t.cb ? CLASS_NAMES[t.ca] : `${CLASS_NAMES[t.ca]} -> ${CLASS_NAMES[t.cb]}`));
}

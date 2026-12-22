import { CLASS_NAMES, K_NAMES } from "./pic.ts";
import { Stream } from "./stream.ts";
import { GROUPS, mbBits, summarise } from "./summary.ts";
import { COST_NAMES, Trace } from "./trace.ts";

const USAGE = `usage: analyse <stream.264> [options]
  --trace <file>     check the stream against an x264 --dump-trace file
  --json <file>      write per-frame results as JSON
  --mb <f>:<x>,<y>   list every syntax element of one macroblock of display frame f
  --coded            list frames in coding order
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
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const tracePath = opt("--trace"), jsonPath = opt("--json"), mbSpec = opt("--mb");
const coded = flag("--coded"), quiet = flag("--quiet");
if (args.length !== 1) fail(USAGE);

const t0 = performance.now();
const stream = new Stream(Deno.readFileSync(args[0]));
const sps = stream.sps;
if (!sps) fail("no SPS found: is this an Annex B H.264 stream?");
const trace = tracePath ? new Trace(Deno.readFileSync(tracePath), sps.bitDepth) : null;
console.log(`${args[0]}: ${sps.width}x${sps.height}, ${sps.bitDepth}-bit, ${stream.pics.length} frames` +
  (stream.x264 ? `, x264 core ${stream.x264.core}` : "") + (sps.fps ? `, ${(sps.fps[0] / sps.fps[1]).toFixed(3)} fps` : ""));
if (trace && trace.frames.length !== stream.pics.length) console.log(`trace holds ${trace.frames.length} frames, stream ${stream.pics.length}`);

if (mbSpec) {
  const m = /^(\d+):(\d+),(\d+)$/.exec(mbSpec) ?? fail("--mb wants frame:x,y");
  const id = stream.order[+m[1]] ?? fail("no such frame");
  const mb = +m[3] * sps.mbW + +m[2];
  const dec = stream.decode(id, { detail: new Set([mb]) });
  const pic = dec.pic;
  console.log(`frame ${m[1]} (coded ${id}, ${dec.info.type}) macroblock ${mb}: ${CLASS_NAMES[pic.cls[mb]]}, QP ${pic.qp[mb]}, ${mbBits(pic, mb).toFixed(3)} bits`);
  console.log("element".padEnd(46) + "block".padEnd(14) + "value".padStart(10) + "bins".padStart(6) + "bits".padStart(10));
  for (const e of pic.detail?.get(mb) ?? []) {
    const name = e.elem >= 0 ? `${K_NAMES[e.kind]}: ${e.name}` : e.name;
    const value = e.name.startsWith("mvd") ? `${e.value >> 16},${(e.value << 16) >> 16}` : String(e.value);
    console.log(name.padEnd(46) + e.at.padEnd(14) + value.padStart(10) + String(e.bins).padStart(6) + e.bits.toFixed(3).padStart(10));
  }
  const tf = trace?.frames[id], look = tf && trace!.lookMb(tf, mb);
  if (tf && look) {
    console.log(`encoder: ratecontrol QP ${tf.qpAvgRc.toFixed(2)}, AQ offset ${look.aq.toFixed(2)}, with MB-tree ${look.total.toFixed(2)}` +
      ` (${tf.look!.keptAsRef ? "applied" : "not applied: frame is not a reference"}), size estimate ${trace!.mbBits(tf, mb)} bits`);
    if (tf.look!.hasCosts) {
      console.log(`lookahead: intra cost ${look.intraCost}, cost ${look.interCost} using ${["intra", "list 0", "list 1", "both lists"][look.lists]}` +
        `, references ${tf.look!.distL0} back and ${tf.look!.distL1} ahead`);
    }
  }
  const an = tf && trace!.analysisMb(tf, mb);
  if (an) {
    console.log(`analysis: a bit is worth ${an.lambda} SATD or ${an.lambda2.toFixed(1)} squared error; error before deblocking ${an.ssd[0]} luma, ${an.ssd[1]} chroma`);
    const cost = (row: Int32Array | null, i: number) => (row && row[i] >= 0 ? String(row[i]) : "-").padStart(12);
    if (an.satd || an.rd) {
      console.log("mode tried".padEnd(12) + "SATD cost".padStart(12) + "RD cost".padStart(12));
      COST_NAMES.forEach((name, i) => {
        if ([an.satd, an.rd].some((r) => r && r[i] >= 0)) console.log(name.padEnd(12) + cost(an.satd, i) + cost(an.rd, i));
      });
    }
  }
  Deno.exit(0);
}

const rows = [];
const totals: Record<string, number> = Object.fromEntries(GROUPS.map((g) => [g, 0]));
let worstResidue = 0, open = 0, mismatched = 0, totalBytes = 0;
let bitErrSum = 0, bitErrAbs = 0, bitErrN = 0;
if (!quiet) {
  console.log(["disp", "coded", "type", "bytes", "qp", "intra", "inter", "skip", ...GROUPS].map((s, i) => i < 3 ? s.padEnd(6) : s.padStart(9)).join(""));
}
const lines: string[] = [];
for (const info of stream.pics) {
  const dec = stream.decode(info.id);
  const s = summarise(dec);
  rows.push(s);
  totalBytes += s.bytes;
  for (const g of GROUPS) totals[g] += s.bits[g];
  if (Math.abs(s.residue) > Math.abs(worstResidue)) worstResidue = s.residue;
  if (!s.closed) open++;
  let note = "";
  if (Math.abs(s.residue) > 1e-5 || !s.closed) note = `  LEDGER OPEN (${s.residue.toFixed(6)} bits)`;
  if (trace) {
    const tf = trace.frames[info.id];
    const diffs = !tf ? ["frame missing from trace"] : tf.poc !== info.poc || tf.size !== info.bytes
      ? [`frame does not match trace: poc ${info.poc}/${tf.poc}, bytes ${info.bytes}/${tf.size}`]
      : trace.compare(tf, dec.pic);
    if (diffs.length) {
      mismatched++;
      note += `  TRACE MISMATCH`;
      if (mismatched <= 3) for (const d of diffs.slice(0, 8)) note += `\n      ${d}`;
    } else if (tf) {
      for (let mb = 0; mb < dec.pic.n; mb++) {
        const e = trace.mbBits(tf, mb) - mbBits(dec.pic, mb);
        bitErrSum += e, bitErrAbs += Math.abs(e), bitErrN++;
      }
    }
  }
  lines[coded ? info.id : info.display] = [String(info.display).padEnd(6), String(info.id).padEnd(6), info.type.padEnd(6),
    String(s.bytes).padStart(9), s.qp.toFixed(2).padStart(9), String(s.intra).padStart(9), String(s.inter).padStart(9),
    String(s.skip).padStart(9), ...GROUPS.map((g) => s.bits[g].toFixed(1).padStart(9))].join("") + note;
}
if (!quiet) for (const l of lines) console.log(l);

const totalBits = totalBytes * 8;
console.log(`\ntotal ${totalBytes} bytes; ` + GROUPS.map((g) => `${g} ${(totals[g] / totalBits * 100).toFixed(2)}%`).join(", "));
console.log(`ledger: worst residue ${worstResidue.toExponential(2)} bits, ${open} frame(s) with a slice not ending on its stop bit`);
if (trace) {
  console.log(`trace: ${mismatched} of ${stream.pics.length} frames differ from the encoder's record`);
  if (bitErrN) console.log(`trace: x264's per-macroblock size estimate is off by ${(bitErrSum / bitErrN).toFixed(3)} bits on average, ${(bitErrAbs / bitErrN).toFixed(3)} absolute`);
}
console.log(`${((performance.now() - t0) / 1000).toFixed(2)} s`);
if (jsonPath) {
  Deno.writeTextFileSync(jsonPath, JSON.stringify({
    width: sps.width, height: sps.height, bitDepth: sps.bitDepth, mbW: sps.mbW, mbH: sps.mbH, x264: stream.x264,
    columns: K_NAMES, frames: rows,
  }));
}
Deno.exit(open || mismatched || Math.abs(worstResidue) > 1e-6 ? 1 : 0);

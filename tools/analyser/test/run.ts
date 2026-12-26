// Encodes a matrix of x264 settings with --dump-trace and checks, for every
// frame, that the bit ledger closes, that the parsed decisions equal the
// encoder's own record, and that the reconstructed samples equal ffmpeg's.
// Checks that the rest of the trace is consistent with the stream and itself.
// Also checks that tracing leaves the stream unchanged, and that comparing two
// streams finds the differences there are and no others, and that a run over
// several clips adds up, as do two directories of encodes made by hand.
//
//   deno task test [clip.y4m ...]        clips default to $X264_CLIPS/*_cif.y4m
import { createHash } from "node:crypto";
import { bdRate, Clip, clipBdRate, clipGain, differing, gainAt, groupChange, kbps, mean, Results, sizeChange, totalBits } from "../src/clips.ts";
import { Directories, Encoded, pairUp, readName, readRate } from "../src/dirs.ts";
import { blank } from "../src/measure.ts";
import { compareSignatures, DIFF_KINDS, signature } from "../src/diff.ts";
import { toMp4 } from "../src/mp4.ts";
import { Reconstructor } from "../src/recon.ts";
import { type PicInfo, Stream } from "../src/stream.ts";
import { Trace, type TraceFrame } from "../src/trace.ts";
import { Unsupported } from "../src/params.ts";
import { CLASS_NAMES } from "../src/pic.ts";
import { frameSsd, mbSsd, psnr, Y4m } from "../src/y4m.ts";
import { clipsPage, firstView } from "../web/clips.ts";
import { graph, hasGraph, probe, W } from "../web/graph.ts";
import { buildPage } from "../scripts/build.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const X264 = Deno.env.get("X264") ?? ROOT + "x264";
const CLIPS = Deno.env.get("X264_CLIPS") ?? Deno.env.get("HOME") + "/x264-clips";
const FFMPEG = Deno.env.get("FFMPEG") ?? "ffmpeg";
const FRAMES = Deno.env.get("FRAMES") ?? "24";

/** Name, settings, and whether to encode a 10-bit version of the clips. */
const CASES: [string, string, boolean?][] = [
  ["defaults", ""],
  ["ultrafast", "--preset ultrafast"],
  ["superfast", "--preset superfast"],
  ["faster", "--preset faster"],
  ["slow", "--preset slow"],
  ["veryslow", "--preset veryslow"],
  ["placebo", "--preset placebo"],
  ["baseline", "--profile baseline"],
  ["main", "--profile main"],
  ["cavlc", "--no-cabac"],
  ["cavlc slower all partitions", "--no-cabac --preset slower --partitions all"],
  ["cavlc low qp", "--no-cabac --qp 4"],
  ["cavlc high qp", "--no-cabac --qp 48"],
  ["temporal direct", "--direct temporal"],
  ["temporal direct cavlc", "--direct temporal --no-cabac --preset slow"],
  ["direct auto, 16 b-frames", "--direct auto --bframes 16 --b-adapt 2"],
  ["no b-pyramid", "--b-pyramid none --bframes 5"],
  ["strict b-pyramid", "--b-pyramid strict --bframes 6 --b-adapt 0"],
  ["no b-frames", "--bframes 0"],
  ["4 slices", "--slices 4"],
  ["slice max size", "--slice-max-size 400"],
  ["slice max mbs", "--slice-max-mbs 50 --no-cabac"],
  ["constrained intra", "--constrained-intra"],
  ["constrained intra cavlc", "--constrained-intra --no-cabac --qp 30"],
  ["16 refs", "--ref 16 --preset slow"],
  ["1 ref", "--ref 1"],
  ["weightp 1", "--weightp 1"],
  ["no weightb", "--no-weightb --weightp 0"],
  ["open gop", "--open-gop --keyint 8 --min-keyint 2"],
  ["short gop", "--keyint 5 --min-keyint 5"],
  ["intra only", "--keyint 1"],
  ["intra refresh", "--intra-refresh --keyint 12"],
  ["intra refresh, no psy", "--intra-refresh --keyint 12 --no-psy"],
  ["no 8x8dct, small partitions", "--no-8x8dct --partitions all --preset slow"],
  ["qp 1", "--qp 1"],
  ["qp 1 no psy (PCM)", "--qp 1 --psy-rd 0:0 --preset slow"],
  ["qp 51", "--qp 51"],
  ["crf 40", "--crf 40"],
  ["vbv", "--vbv-maxrate 200 --vbv-bufsize 60"],
  ["cbr filler", "--bitrate 800 --vbv-maxrate 800 --vbv-bufsize 400 --nal-hrd cbr"],
  ["zerolatency", "--tune zerolatency"],
  ["sliced threads", "--sliced-threads --threads 4"],
  ["frame threads", "--threads 6"],
  ["1 thread", "--threads 1"],
  ["aud, sps-id, stitchable", "--aud --sps-id 3 --stitchable"],
  ["no deblock", "--no-deblock"],
  ["deblock offsets", "--deblock -2:1"],
  ["cropped", "--vf crop:2,4,8,6"],
  ["jvt matrices", "--cqm jvt"],
  ["tesa, long vectors", "--me tesa --merange 48 --subme 9"],
  ["no fast pskip, no decimate", "--no-fast-pskip --no-dct-decimate --trellis 0"],
  ["no mbtree, aq 2", "--no-mbtree --aq-mode 2"],
  ["film grain tune", "--tune grain"],
  ["10-bit", "--output-depth 10"],
  ["10-bit ultrafast", "--output-depth 10 --preset ultrafast"],
  ["10-bit slow", "--output-depth 10 --preset slow"],
  ["10-bit placebo", "--output-depth 10 --preset placebo"],
  ["10-bit cavlc", "--output-depth 10 --no-cabac --preset slower --partitions all"],
  ["10-bit cavlc low qp", "--output-depth 10 --no-cabac --qp 4"],
  ["10-bit temporal direct", "--output-depth 10 --direct temporal"],
  ["10-bit weightp 1", "--output-depth 10 --weightp 1"],
  ["10-bit 4 slices, constrained intra", "--output-depth 10 --slices 4 --constrained-intra"],
  ["10-bit intra only", "--output-depth 10 --keyint 1"],
  ["10-bit intra refresh", "--output-depth 10 --intra-refresh --keyint 12"],
  ["10-bit no 8x8dct, small partitions", "--output-depth 10 --no-8x8dct --partitions all --preset slow"],
  // The options count QPs from 0, which is -12 in the stream.
  ["10-bit qp 1", "--output-depth 10 --qp 1"],
  ["10-bit qp 1 no psy (PCM)", "--output-depth 10 --qp 1 --psy-rd 0:0 --preset slow"],
  ["10-bit qp 1 cavlc", "--output-depth 10 --qp 1 --no-cabac"],
  ["10-bit qp 12", "--output-depth 10 --qp 12"],
  ["10-bit qp 63", "--output-depth 10 --qp 63"],
  ["10-bit crf -6", "--output-depth 10 --crf -6"],
  ["10-bit vbv", "--output-depth 10 --vbv-maxrate 200 --vbv-bufsize 60"],
  ["10-bit deblock offsets", "--output-depth 10 --deblock -2:1"],
  ["10-bit cropped", "--output-depth 10 --vf crop:2,4,8,6"],
  ["10-bit jvt matrices", "--output-depth 10 --cqm jvt"],
  ["10-bit from 10-bit", "--output-depth 10", true],
  ["10-bit from 10-bit, low qp", "--output-depth 10 --qp 8", true],
  ["8-bit from 10-bit", "--output-depth 8", true],
];
if (await exists(ROOT + "encoder/mvtrellis.c")) CASES.push(["mv trellis", "--mv-trellis"]);

// Without rate-distortion decisions x264 decides the same whatever the entropy coder. The second
// pair keeps frame types and reference lists alike, so that an index means the same in both.
const FIXED = "--b-adapt 0 --scenecut 0 --weightp 0";
const PAIRS: [string, string, string][] = [
  ["entropy coders", "--preset ultrafast --8x8dct --bframes 3 --qp 26", "--preset ultrafast --8x8dct --bframes 3 --qp 26 --cabac"],
  ["subme", FIXED, `${FIXED} --subme 4`],
  ["10-bit entropy coders", "--output-depth 10 --preset ultrafast --8x8dct --bframes 3 --qp 38", "--output-depth 10 --preset ultrafast --8x8dct --bframes 3 --qp 38 --cabac"],
  ["8-bit and 10-bit", FIXED, `${FIXED} --output-depth 10`],
];

const UNSUPPORTED: [string, string][] = [
  ["interlaced", "--tff"],
  ["10-bit 4:2:2", "--output-depth 10 --output-csp i422"],
  ["4:4:4", "--output-csp i444"],
  ["lossless", "--qp 0"],
];

async function exists(p: string) {
  try {
    await Deno.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function x264(args: string[]) {
  const out = await new Deno.Command(X264, { args, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) throw new Error(`x264 ${args.join(" ")}\n${new TextDecoder().decode(out.stderr).trim()}`);
}

/** What ffmpeg decodes, in output order: the time stamp of each frame and its MD5. */
async function ffmpegFrames(file: string, depth: number): Promise<{ pts: number; md5: string }[]> {
  const args = ["-v", "error", "-i", file, "-fps_mode", "passthrough", "-pix_fmt", depth > 8 ? `yuv420p${depth}le` : "yuv420p", "-f", "framemd5", "-"];
  const out = await new Deno.Command(FFMPEG, { args, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) throw new Error(`ffmpeg: ${new TextDecoder().decode(out.stderr).trim()}`);
  const lines = new TextDecoder().decode(out.stdout).split("\n").filter((l) => l && !l.startsWith("#"));
  return lines.map((l) => l.split(",").map((x) => x.trim())).map((x) => ({ pts: Number(x[2]), md5: x[x.length - 1] }));
}

/** A version of the clip that uses all of 10 bits: blurred, so that the samples fall between the steps of 8. */
async function deep(clip: string): Promise<string> {
  const out = `${tmp}/${clip.split("/").pop()!.replace(/\.y4m$/, "")}_10bit.y4m`;
  if (await exists(out)) return out;
  const args = ["-v", "error", "-i", clip, "-frames:v", FRAMES, "-vf", "format=yuv420p10le,gblur=sigma=0.6", "-pix_fmt", "yuv420p10le", "-strict", "-1", out];
  const r = await new Deno.Command(FFMPEG, { args, stderr: "piped" }).output();
  if (!r.success) throw new Error(`ffmpeg: ${new TextDecoder().decode(r.stderr).trim()}`);
  return out;
}

function same(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The lookahead, ratecontrol, frame type and analysis records of one frame. */
function checkTrace(trace: Trace, f: TraceFrame, info: PicInfo, stream: Stream): string[] {
  const out: string[] = [], n = trace.mbW * trace.mbH;
  if (!f.look || !f.rate || !f.slicetype || !f.analysisOffset) return ["incomplete trace"];
  if (Math.abs(f.rate.qp - f.qpAvgRc) > 0.01 && !f.rate.vbv) out.push(`ratecontrol QP ${f.rate.qp}, frame record ${f.qpAvgRc}`);
  const type = { I: "IDR", i: "I", P: "P", B: "Bref", b: "B" }[info.type];
  if (f.slicetype.type !== type) out.push(`frame type ${f.slicetype.type}, stream ${type}`);
  if (f.slicetype.type !== "Bref" && f.slicetype.type !== "B") {
    let run = 0;
    for (let d = info.display - 1; d >= 0 && /[bB]/.test(stream.pics[stream.order[d]].type); d--) run++;
    if (f.slicetype.bframes !== run) out.push(`${f.slicetype.bframes} B-frames before it, stream ${run}`);
  }
  const { costs, n: side } = f.slicetype, { distL0, distL1, cost, costIntra } = f.look;
  if (cost >= 0 && costs[distL0 * side + distL1] !== cost) out.push("lookahead cost is not the one in the matrix");
  if (costIntra >= 0 && costs[0] !== costIntra) out.push("lookahead intra cost is not the one in the matrix");
  // MB-tree's offset follows from the inherited cost, up to a constant for weighted prediction.
  const qcomp = Number(stream.x264?.options.qcomp ?? 0.6);
  if (f.look.keptAsRef && stream.x264?.options.mbtree === "1") {
    let lo = Infinity, hi = -Infinity;
    for (let m = 0; m < n; m++) {
      const l = trace.lookMb(f, m)!, intra = Math.round(l.scaledIntra);
      if (!intra) continue;
      const d = l.total - (l.aq - 5 * (1 - qcomp) * Math.log2((intra + l.propagate * 2) / intra));
      lo = Math.min(lo, d), hi = Math.max(hi, d), treeN++;
    }
    // x264 finishes the offsets of the references it expects next. When a keyframe changes that plan,
    // the inherited cost of a frame can move on without its offsets.
    see("references with MB-tree offsets");
    if (hi - lo > 0.05 && stream.pics.slice(info.id).some((p) => p.idr && p.display > info.display && p.display <= info.display + 4)) {
      see("references with stale MB-tree offsets, before a keyframe");
    } else if (hi - lo > 0.05) out.push(`MB-tree offsets are ${lo.toFixed(2)} to ${hi.toFixed(2)} from what the inherited cost gives`);
  }
  return out;
}

let clips = Deno.args.filter((a) => !a.startsWith("-"));
if (!clips.length) {
  for await (const e of Deno.readDir(CLIPS)) if (e.name.endsWith("_cif.y4m")) clips.push(`${CLIPS}/${e.name}`);
  clips.sort();
}
const only = Deno.env.get("ONLY");
const tmp = await Deno.makeTempDir({ prefix: "x264-analyser-" });
let failures = 0, frames = 0, mbs = 0, runs = 0, qpN = 0, qpNear = 0, treeN = 0, ssdN = 0;
const classes = new Array<number>(19).fill(0);
const seen: Record<string, number> = {};
const see = (k: string, n = 1) => seen[k] = (seen[k] ?? 0) + n;
const t0 = performance.now();

for (const [name, opts, ten] of CASES) {
  if (only && !name.includes(only)) continue;
  const bad: string[] = [];
  for (const original of clips) {
    const clip = ten ? await deep(original) : original;
    const base = `${tmp}/t`;
    const args = [...opts.split(" ").filter(Boolean), "--frames", FRAMES, "--quiet", "--no-progress"];
    try {
      await x264([...args, "--dump-trace", `${base}.x264t`, "-o", `${base}.264`, clip]);
      const data = Deno.readFileSync(`${base}.264`);
      let traced = data;
      const one: string[] = [];
      if (opts.includes("vbv")) {
        // With VBV and threads x264's output varies from run to run on its own.
        one.push("--threads", "1");
        await x264([...args, ...one, "--dump-trace", `${base}.one.x264t`, "-o", `${base}.one.264`, clip]);
        traced = Deno.readFileSync(`${base}.one.264`);
      }
      await x264([...args, ...one, "-o", `${base}.plain.264`, clip]);
      if (!same(traced, Deno.readFileSync(`${base}.plain.264`))) bad.push(`${clip}: stream changes when tracing`);
      const stream = new Stream(data), depth = stream.sps!.bitDepth, trace = new Trace(Deno.readFileSync(`${base}.x264t`), depth);
      if (depth !== (opts.includes("--output-depth 10") ? 10 : 8)) bad.push(`${clip}: ${depth}-bit`);
      see(`${depth}-bit frames`, stream.pics.length);
      if (stream.nals.reduce((s, n) => s + n.size, 0) !== data.length) bad.push(`${clip}: NAL sizes do not sum to the file size`);
      if (trace.frames.length !== stream.pics.length) bad.push(`${clip}: ${stream.pics.length} frames, trace has ${trace.frames.length}`);
      for (const info of stream.pics) {
        const dec = stream.decode(info.id);
        frames++, mbs += dec.pic.n;
        for (let m = 0; m < dec.pic.n; m++) classes[dec.pic.cls[m]]++;
        if (info.slices.length > 1) see("frames with several slices");
        for (const sl of info.slices) {
          see(sl.pps.cabac ? "CABAC slices" : "CAVLC slices");
          if (sl.hdr.reorder[0].length || sl.hdr.reorder[1].length) see("slices with reference reordering");
          if (sl.hdr.mmco) see("slices with MMCO");
          if (sl.hdr.weights) see("slices with explicit weights");
          if (sl.hdr.type === 1) see(sl.hdr.directSpatial ? "spatial direct slices" : "temporal direct slices");
          if (new Set(sl.lists[0]).size < sl.lists[0].length) see("slices with a duplicated reference");
        }
        see("emulation prevention bytes", dec.overhead.emulationPrevention / 8);
        if (info.type === "i") see("non-IDR I frames");
        // The rounding errors of the sum grow with the frame.
        if (Math.abs(dec.residue) > 1e-6 + info.bytes * 8e-11) bad.push(`${clip} frame ${info.id}: ledger off by ${dec.residue} bits`);
        if (!dec.slices.every((s) => s.closed)) bad.push(`${clip} frame ${info.id}: slice does not end on its stop bit`);
        if (dec.slices.reduce((s, r) => s + r.mbCount, 0) !== dec.pic.n) bad.push(`${clip} frame ${info.id}: macroblock count`);
        const tf = trace.frames[info.id];
        if (!tf) continue;
        if (tf.poc !== info.poc || tf.size !== info.bytes || tf.frame !== info.display) {
          bad.push(`${clip} frame ${info.id}: poc ${info.poc}/${tf.poc} bytes ${info.bytes}/${tf.size} display ${info.display}/${tf.frame}`);
          continue;
        }
        for (const d of trace.compare(tf, dec.pic, 3)) bad.push(`${clip} frame ${info.id} (${info.type}): ${d}`);
        // The traced QP offsets must explain the coded QPs. Only macroblocks that code a QP count,
        // and ratecontrol must hold one QP for the frame, so VBV and QP-RD presets are left out, as is
        // intra refresh, where x264 lowers the QP of the refreshed columns on purpose.
        if (tf.look && !/vbv|bitrate|veryslow|placebo|subme|qp 51|qp 63|qp 1\b|intra-refresh/.test(opts)) {
          let n = 0, near = 0;
          for (let m = 0; m < dec.pic.n; m++) {
            if (!dec.pic.cbp[m] && dec.pic.cls[m] !== 2) continue;
            n++;
            if (Math.abs(dec.pic.qp[m] - (tf.qpAvgRc + trace.lookMb(tf, m)!.applied)) <= 1.51) near++;
          }
          qpN += n, qpNear += near;
          if (n > 40 && near / n < 0.9) bad.push(`${clip} frame ${info.id}: traced QP offsets explain only ${near} of ${n} macroblock QPs`);
        }
        if (opts === "--mv-trellis" && info.type === "P" && !tf.layers.some((l) => l.name.startsWith("mv-trellis"))) {
          bad.push(`${clip} frame ${info.id}: x264_trace_value left no layer`);
        }
        for (const d of checkTrace(trace, tf, info, stream)) bad.push(`${clip} frame ${info.id} (${info.type}): ${d}`);
        if (bad.length > 12) break;
      }
      const want = (await ffmpegFrames(`${base}.264`, depth)).map((f) => f.md5), recon = new Reconstructor(stream);
      if (want.length !== stream.pics.length) bad.push(`${clip}: ffmpeg decodes ${want.length} frames, not ${stream.pics.length}`);
      // The player gets the same pictures, at even distances from 0 on.
      await Deno.writeFile(`${base}.mp4`, toMp4(stream));
      const played = await ffmpegFrames(`${base}.mp4`, depth), step = played[1]?.pts || 1;
      if (played.length !== want.length || played.some((f, i) => f.md5 !== want[i])) bad.push(`${clip}: the MP4 file does not play the same pictures`);
      else if (played.some((f, i) => f.pts !== i * step)) bad.push(`${clip}: the MP4 file shows them at the wrong time`);
      const wrong: number[] = [];
      for (const info of stream.pics) {
        const s = recon.picture(info.id).cropped(info.sps), got = createHash("md5").update(new Uint8Array(s.buffer, s.byteOffset, s.byteLength)).digest("hex");
        if (got !== want[info.display]) wrong.push(info.id);
      }
      // The encoder's distortion must be what the reconstruction gives against the source, before deblocking.
      if (!opts.includes("--vf")) {
        const source = new Y4m(Deno.readFileSync(clip));
        for (const type of "IPbB") {
          const info = stream.pics.findLast((p) => p.type === type);
          if (!info) continue;
          const src = source.frame(info.display, depth)!, pre = recon.detail(info.id).pre!, tf = trace.frames[info.id];
          for (let m = 0; m < trace.mbW * trace.mbH; m++) {
            const got = mbSsd(src, pre, m), want = trace.analysisMb(tf, m)!;
            if (want.masked) {
              see("macroblocks masked by intra refresh");
              continue;
            }
            ssdN++;
            if (got[0] === want.ssd[0] && got[1] === want.ssd[1]) continue;
            bad.push(`${clip} frame ${info.id} (${type}) mb ${m}: error against the source is ${got}, encoder says ${want.ssd}`);
            break;
          }
        }
      }
      if (wrong.length) bad.push(`${clip}: samples differ from ffmpeg in ${wrong.length} frames, first in coding order ${wrong[0]} (${stream.pics[wrong[0]].type})`);
    } catch (e) {
      bad.push(`${clip}: ${(e as Error).message}`);
    }
    runs++;
  }
  console.log(`${bad.length ? "FAIL" : "ok  "}  ${name}${opts ? `  (${opts})` : ""}`);
  for (const b of bad.slice(0, 6)) console.log(`        ${b.replace(CLIPS + "/", "")}`);
  if (bad.length) failures++;
}

/** The kind of difference of every macroblock, per frame in display order. */
function diffFrames(a: Stream, b: Stream): Uint8Array[] {
  const sig = (s: Stream, id: number) => signature(s.decode(id, { coefs: true }), (i) => s.pics[i].display);
  return a.order.map((id, f) => compareSignatures(sig(a, id), sig(b, b.order[f])).kinds);
}

for (const [name, optsA, optsB] of PAIRS) {
  if (only && !name.includes(only)) continue;
  const bad: string[] = [], counts = DIFF_KINDS.map(() => 0);
  for (const clip of clips) {
    const args = (o: string, f: string) => [...o.split(" "), "--frames", FRAMES, "--quiet", "--no-progress", "--dump-trace", `${tmp}/${f}.x264t`, "-o", `${tmp}/${f}.264`, clip];
    try {
      await x264(args(optsA, "a")), await x264(args(optsB, "b"));
      const [a, b] = ["a", "b"].map((f) => new Stream(Deno.readFileSync(`${tmp}/${f}.264`))), trace = new Trace(Deno.readFileSync(`${tmp}/a.x264t`), a.sps!.bitDepth);
      if (a.pics.length !== b.pics.length) throw new Error("the streams differ in length");
      diffFrames(a, b).forEach((kinds, f) => {
        kinds.forEach((k) => counts[k]++);
        if (optsA.includes("ultrafast")) {
          const mb = kinds.findIndex((k) => k > 0);
          if (mb >= 0) bad.push(`${clip} frame ${f} mb ${mb}: ${DIFF_KINDS[kinds[mb]]} differs`);
          return;
        }
        // A's trace against B's picture is a second opinion that shares no code with the signatures.
        const other = b.decode(b.order[f]).pic, listed = trace.compare(trace.frames[a.order[f]], other, Infinity);
        const differ = new Set<number>();
        for (const l of listed) {
          const mb = parseInt(l.slice(3));
          // The QP of a block without coefficients is not a decision.
          if (!/\) qp:/.test(l) || other.cbp[mb] || other.cls[mb] === 2) differ.add(mb);
        }
        kinds.forEach((k, mb) => {
          if (DIFF_KINDS[k] !== "residual" && differ.has(mb) !== k > 0) bad.push(`${clip} frame ${f} mb ${mb}: compared as ${DIFF_KINDS[k]}, the trace says otherwise`);
        });
      });
    } catch (e) {
      bad.push(`${clip}: ${(e as Error).message}`);
    }
    runs += 2;
  }
  console.log(`${bad.length ? "FAIL" : "ok  "}  compare ${name}  (${DIFF_KINDS.map((k, i) => `${k} ${counts[i]}`).join(", ")})`);
  for (const b of bad.slice(0, 6)) console.log(`        ${b.replace(CLIPS + "/", "")}`);
  if (bad.length) failures++;
}

for (const [name, opts] of UNSUPPORTED) {
  if (only && !name.includes(only)) continue;
  let msg = "accepted";
  try {
    await x264([...opts.split(" "), "--frames", "3", "--quiet", "--no-progress", "-o", `${tmp}/u.264`, clips[0]]);
    const s = new Stream(Deno.readFileSync(`${tmp}/u.264`));
    s.decode(0);
  } catch (e) {
    msg = e instanceof Unsupported ? `refused: ${e.message}` : `ERROR ${(e as Error).message}`;
  }
  const ok = msg.startsWith("refused");
  console.log(`${ok ? "ok  " : "FAIL"}  unsupported ${name}  (${msg})`);
  if (!ok) failures++;
}

/** Runs the clips command, and checks its results against the streams it wrote and against each other. */
async function clipsCase(name: string, optsB: string | null, check: (r: Results, bad: string[]) => void, list = clips.slice(0, 2)) {
  if (only && !name.includes(only)) return;
  const bad: string[] = [], dir = `${tmp}/clips`;
  const run = async () => {
    const o = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-read", "--allow-write", "--allow-run", "--allow-env", new URL("../src/cli_clips.ts", import.meta.url).pathname,
        "-o", dir, "--x264", X264, ...optsB === null ? [] : ["--b", optsB], "--crf", "24,30,36", "--frames", "12", ...list],
    }).output();
    const text = new TextDecoder().decode(o.stdout) + new TextDecoder().decode(o.stderr);
    if (!o.success) throw new Error(text.trim().split("\n").slice(-3).join(" "));
    return text;
  };
  try {
    await run();
    const r: Results = JSON.parse(Deno.readTextFileSync(`${dir}/results.json`));
    if (r.clips.length !== list.length || r.clips.some((c) => c.points.length !== 3)) bad.push("clips or rates are missing");
    for (const c of r.clips) for (const p of c.points) for (const e of p.b ? [p.a, p.b] : [p.a]) {
      const stream = new Stream(Deno.readFileSync(`${dir}/${e.stream}`)), at = `${c.name} ${p.rate}`;
      // Without the settings string, which the results leave out; its start code and header stay.
      const bits = stream.pics.reduce((a, p) => a + p.nals.reduce((s, n) => s + (n.type === 6 ? n.payload + 1 - n.offset : n.size) * 8, 0), 0), blocks = stream.pics.length * Math.ceil(c.width / 16) * Math.ceil(c.height / 16);
      if (Math.abs(totalBits(e) - bits) > 1) bad.push(`${at}: ${totalBits(e)} bits by kind, ${bits} in the frames`);
      if (e.intra + e.inter + e.skip !== blocks) bad.push(`${at}: ${e.intra + e.inter + e.skip} of ${blocks} blocks counted`);
      if (Math.abs(kbps(c, e) - bits * c.fps / c.frames / 1000) > 0.01) bad.push(`${at}: ${kbps(c, e)} kb/s`);
      if (!(e.psnr[0] > 20 && e.ssim > 0.5 && e.ssim < 1)) bad.push(`${at}: PSNR ${e.psnr[0]}, SSIM ${e.ssim}`);
      // Our own PSNR, which the page shows for a frame, has to be x264's. But x264 does not deblock
      // B-frames that nothing refers to, and measures them as they are.
      const near = stream.pics.some((i) => i.type === "b") ? 0.1 : 0.002;
      const source = new Y4m(Deno.readFileSync(c.source!.path)), recon = new Reconstructor(stream), depth = stream.sps!.bitDepth;
      const own = mean(stream.pics.map((i) => psnr(frameSsd(recon.picture(i.id), source.frame(i.display, depth)!, i.sps)[0], c.width * c.height, depth)));
      if (Math.abs(own - e.psnr[0]) > near) bad.push(`${at}: PSNR ${own}, x264 says ${e.psnr[0]}`);
      if (p.b && Math.abs(groupChange(p).reduce((a, b) => a + b, 0) - sizeChange(p)) > 1e-6) bad.push(`${at}: the changes by kind do not add up`);
    }
    for (const c of r.clips) if (c.total !== new Y4m(Deno.readFileSync(c.source!.path)).count) bad.push(`${c.name}: said to have ${c.total} frames`);
    check(r, bad);
    const html = clipsPage(r, firstView(r)), stray = /undefined|NaN|Infinity|\[object/.exec(html);
    if (stray) bad.push(`the page says ${stray[0]}`);
    for (const c of list) if (!html.includes(`>${c.split("/").pop()!.replace(/\.y4m$/, "")}</a>`)) bad.push(`the page lacks ${c}`);
    if (!/6 of 6 were done before/.test(await run())) bad.push("a second run did not take over the first one's results");
    runs += r.clips.length * 3 * r.configs.length;
  } catch (e) {
    bad.push((e as Error).message);
  }
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  console.log(`${bad.length ? "FAIL" : "ok  "}  ${name}`);
  for (const b of bad.slice(0, 6)) console.log(`        ${b}`);
  if (bad.length) failures++;
}
await clipsCase("clips, one configuration", null, (r, bad) => r.configs.length === 1 || bad.push("found two configurations"));
await clipsCase("clips, the same twice", "", (r, bad) => {
  for (const c of r.clips) for (const p of c.points) if (sizeChange(p) || differing(p)) bad.push(`${c.name} ${p.rate}: ${sizeChange(p)}%, ${differing(p)}% of blocks differ`);
});
await clipsCase("clips, a worse one", "--subme 1 --me dia --ref 1 --bframes 0", (r, bad) => {
  for (const c of r.clips) {
    const v = clipBdRate(c, "psnr");
    if (!(v > 0)) bad.push(`${c.name}: BD-rate ${v}%`);
  }
});
await clipsCase("clips, 10-bit against 8-bit", "--output-depth 10", (r, bad) => {
  // Deciding with more precision changes details, not the quality a CRF stands for.
  for (const c of r.clips) for (const { rate, a, b } of c.points) {
    if (Math.abs(a.qp - b!.qp) > 1.5 || Math.abs(a.psnr[0] - b!.psnr[0]) > 1) bad.push(`${c.name} ${rate}: QP ${a.qp} and ${b!.qp}, PSNR ${a.psnr[0]} and ${b!.psnr[0]}`);
  }
  if (r.configs.map((c) => c.settings["bit depth"]).join() !== "8,10") bad.push("the bit depths are not among the settings");
}, [clips[0], await deep(clips[0])]);
await clipsCase("clips, 10-bit without B-frames", "--output-depth 10 --bframes 0", () => {}, [clips[0], await deep(clips[0])]);
if (!only || "clips, bd-rate".includes(only)) {
  // By hand: a constant factor on the rate is that factor, whatever the curve; without a common range there is no answer.
  const curve = [[100, 30], [210, 33.1], [450, 36], [1000, 38.7]] as [number, number][];
  const times = (f: number) => bdRate(curve, curve.map(([r, q]) => [r * f, q])), apart = bdRate(curve, curve.map(([r, q]) => [r, q + 20]));
  const ok = Math.abs(times(1)) < 1e-9 && Math.abs(times(0.9) + 10) < 1e-6 && Math.abs(times(1.25) - 25) < 1e-6 && Number.isNaN(apart);
  console.log(`${ok ? "ok  " : "FAIL"}  clips, bd-rate`);
  if (!ok) failures++;
}
if (!only || "directories, pairing".includes(only)) {
  const bad: string[] = [], names = ["foreman_cif", "foreman_cif_15fps", "haibane_pan"];
  const is = (what: string, got: unknown, want: unknown) => JSON.stringify(got) === JSON.stringify(want) || bad.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  is("plain name", readName("foreman_cif-crf23.264", names), { clip: "foreman_cif", before: "", after: "" });
  is("longer clip", readName("foreman_cif_15fps_crf23.264", names), { clip: "foreman_cif_15fps", before: "", after: "" });
  is("labels", readName("skip-fix_haibane_pan-crf22.5-medium.264", names), { clip: "haibane_pan", before: "skip-fix", after: "medium" });
  is("part of a word", readName("myhaibane_pan2.264", names), null);
  is("rate of the name", readRate("a-crf23-slow.264", { rc: "crf", crf: "22.7" }), { mode: "crf", value: 23 });
  is("rate before the extension", ["a-crf23.264", "a_crf22.5.264", "a-qp30.h264"].map((f) => readRate(f, undefined)?.value), [23, 22.5, 30]);
  is("rate of the stream", readRate("a.264", { rc: "cqp", qp: "30" }), { mode: "qp", value: 30 });
  is("no rate", readRate("a.264", undefined), null);
  const pair = (a: string[], b: string[]) => {
    const [x, y] = [a, b].map((l) => l.map((file): Encoded => ({ file, rate: readRate(file, undefined)!, ...readName(file, names)! }))), r = pairUp(x, y);
    return [r.pairs.map((p) => `${p.name}: ${p.a.file} ${p.b.file}`).sort(), r.alone.map((f) => f.file)];
  };
  is("same names", pair(["haibane_pan-crf23.264"], ["haibane_pan-crf23.264"]), [["haibane_pan: haibane_pan-crf23.264 haibane_pan-crf23.264"], []]);
  is("label on one side", pair(["haibane_pan-crf23-medium.264", "haibane_pan-crf23-slow.264"], ["new_haibane_pan-crf23-slow.264", "new_haibane_pan-crf23-medium.264"]), [
    ["haibane_pan-medium: haibane_pan-crf23-medium.264 new_haibane_pan-crf23-medium.264", "haibane_pan-slow: haibane_pan-crf23-slow.264 new_haibane_pan-crf23-slow.264"], [],
  ]);
  is("nothing alike but clip and rate", pair(["haibane_pan-crf23-old.264"], ["haibane_pan-crf23-new.264"]), [["haibane_pan: haibane_pan-crf23-old.264 haibane_pan-crf23-new.264"], []]);
  is("which one?", pair(["haibane_pan-crf23-old.264"], ["haibane_pan-crf23-x.264", "haibane_pan-crf23-y.264"]), [[], ["haibane_pan-crf23-old.264", "haibane_pan-crf23-x.264", "haibane_pan-crf23-y.264"]]);
  is("another rate", pair(["haibane_pan-crf23.264"], ["haibane_pan-crf24.264"]), [[], ["haibane_pan-crf23.264", "haibane_pan-crf24.264"]]);
  console.log(`${bad.length ? "FAIL" : "ok  "}  directories, pairing`);
  for (const b of bad) console.log(`        ${b}`);
  if (bad.length) failures++;
}
if (!only || "directories, gain".includes(only)) {
  // By hand: on a curve that is straight over the logarithm of the size, a constant distance is that distance, and
  // saving a tenth of the bits is worth what the slope says.
  const at = (bits: number, psnr: number) => ({ ...blank(""), bits: [bits], psnr: [psnr, 0, 0] as [number, number, number], ssim: 0.9 }), slope = 5;
  const clip = (sizes: number[], factor: number, more: number): Clip => ({
    name: "c", width: 16, height: 16, fps: 25, frames: 1, source: null,
    points: sizes.map((s, i) => ({ rate: i, a: at(s, slope * Math.log(s)), b: at(s * factor, slope * Math.log(s) + more), diff: null })),
  });
  const near = (c: Clip, want: number) => [clipGain(c, "psnr"), ...c.points.map((p) => gainAt(c, p, "psnr"))].every((v) => Number.isNaN(want) ? Number.isNaN(v) : Math.abs(v - want) < 1e-9);
  const four = [1000, 2500, 5000, 12000], tenth = -slope * Math.log(0.9);
  const ok = near(clip(four, 1, 0.5), 0.5) && near(clip(four, 0.9, 0), tenth) && near(clip(four, 1 / 0.9, 0), -tenth) && near(clip([1000], 1.01, 0.3), 0.3) && near(clip([1000], 0.9, 0.3), NaN);
  console.log(`${ok ? "ok  " : "FAIL"}  directories, gain`);
  if (!ok) failures++;
  // At the marks of A, the graph has to say what the table does.
  const bad: string[] = [], read = (s: string) => [...s.matchAll(/class="n">([^ ]+) dB/g)].map((m) => Number(m[1].replace("−", "-").replace("+", "")));
  for (const c of [clip(four, 0.9, 0.3), clip(four, 1.1, -0.2), clip([1000, 1500], 0.95, 0)]) {
    const svg = graph(c), marks = [...svg.matchAll(/<circle class="a" cx="([\d.]+)"/g)].map((m) => Number(m[1]));
    if (/NaN|undefined|Infinity/.test(svg) || marks.length !== c.points.length) bad.push(`${marks.length} marks: ${svg.slice(0, 200)}`);
    c.points.forEach((p, i) => {
      const [a, b, d] = read(probe(c, marks[i] / W).text);
      // Marks are placed to a tenth of a unit, and values are read to a hundredth.
      if (!(Math.abs(a - p.a.psnr[0]) <= 0.02) || !Number.isNaN(b) && !(Math.abs(d - gainAt(c, p, "psnr")) <= 0.02)) bad.push(`${a}, ${b}, ${d} at point ${i}, not ${p.a.psnr[0]} and ${gainAt(c, p, "psnr")}`);
    });
  }
  if (hasGraph(clip([1000], 1.01, 0.3))) bad.push("draws a curve through one point");
  // Labels as they are read: the strip has its zero and how far it goes to the side that matters, and bitrates are not rounded.
  const labels = (c: Clip) => [...graph(c).matchAll(/<text[^>]*>([^<]*)</g)].map((m) => m[1]);
  for (const [more, want] of [[-0.7, "−0.5"], [0.7, "+0.5"], [-2.5, "−2"]] as const) if (!labels(clip(four, 1, more)).includes(want)) bad.push(`no ${want} for ${more} dB: ${labels(clip(four, 1, more))}`);
  const narrow = clip([44680, 71080], 1, 0.1);
  if (!labels(narrow).includes("1.25k")) bad.push(`${narrow.points.map((p) => kbps(narrow, p.a)).join(" to ")} kb/s is labelled ${labels(narrow)}`);
  console.log(`${bad.length ? "FAIL" : "ok  "}  directories, graph`);
  for (const b of bad.slice(0, 6)) console.log(`        ${b}`);
  if (bad.length) failures++;
}
if (!only || "directories, measuring".includes(only)) {
  const bad: string[] = [], dirs = ["old", "new"].map((d) => `${tmp}/${d}`), cache = `${tmp}/cache`, clip = clips[0], name = clip.split("/").pop()!.replace(/\.y4m$/, "");
  const settle = async () => {
    const d = new Directories(dirs[0], dirs[1], { sources: [clip.replace(/\/[^/]*$/, "")], cache, jobs: 2 }), first = await d.results();
    let r = first;
    while (r.pending) await new Promise((ok) => setTimeout(ok, 50)), r = await d.results();
    return { first, r, d };
  };
  try {
    const said = new Map<string, [number, number]>();
    for (const [i, opts] of ["--output-depth 10", "--subme 1 --me dia --ref 1"].entries()) {
      await Deno.mkdir(dirs[i]);
      for (const crf of ["24", "30", "36"]) {
        // Without B-frames x264 measures what a decoder shows.
        const file = `${i ? "new_" : ""}${name}-crf${crf}.264`, { stderr } = await new Deno.Command(X264, {
          args: [...opts.split(" "), "--bframes", "0", "--threads", "1", "--crf", crf, "--frames", "12", "--psnr", "--ssim", "--no-progress", "-o", `${dirs[i]}/${file}`, clip],
        }).output();
        const log = new TextDecoder().decode(stderr);
        said.set(`${"ab"[i]}/${file}`, [Number(/PSNR Mean Y:([\d.]+) .*kb\/s/.exec(log)?.[1]), Number(/SSIM Mean Y:([\d.]+)/.exec(log)?.[1])]);
      }
    }
    await Deno.writeTextFile(`${dirs[0]}/notes.txt`, "not a stream");
    await Deno.copyFile(`${dirs[0]}/${name}-crf24.264`, `${dirs[0]}/${name}-crf25.264`);
    const { first, r, d } = await settle(), c = r.clips[0];
    if (first.pending !== 3) bad.push(`${first.pending} pairs to measure at first`);
    if (r.clips.length !== 1 || c.name !== name || c.points.length !== 3) bad.push(`found ${r.clips.map((c) => `${c.name} at ${c.points.length} rates`).join(", ") || "no clip"}`);
    if (r.rates.join() !== "24,30,36") bad.push(`found the rates ${r.rates.join()}`);
    if (r.skipped.length !== 1 || !r.skipped[0].reason.includes("no counterpart")) bad.push(`left out ${JSON.stringify(r.skipped)}`);
    for (const p of c.points) for (const e of [p.a, p.b!]) {
      const [psnr, ssim] = said.get(e.stream) ?? [NaN, NaN];
      // x264 prints this many digits, and sums SSIM in single precision.
      if (!(Math.abs(e.psnr[0] - psnr) < 0.0011)) bad.push(`${e.stream}: PSNR ${e.psnr[0]}, x264 says ${psnr}`);
      if (!(Math.abs(e.ssim - ssim) < 2e-5)) bad.push(`${e.stream}: SSIM ${e.ssim}, x264 says ${ssim}`);
      if (await d.stream(e.stream) !== `${dirs["ab".indexOf(e.stream[0])]}/${e.stream.slice(2)}`) bad.push(`${e.stream} is not served`);
    }
    if (!(clipGain(c, "psnr") < 0 && clipBdRate(c, "psnr") > 0)) bad.push(`the worse one gains ${clipGain(c, "psnr")} dB, ${clipBdRate(c, "psnr")}%`);
    if (await d.stream("a/notes.txt") || await d.stream("a/../new/x")) bad.push("serves what is not in the results");
    if ((await d.source(name))?.path !== clip) bad.push("the source is not served");
    const stray = /undefined|NaN|Infinity|\[object/.exec(clipsPage(r, firstView(r)));
    if (stray) bad.push(`the page says ${stray[0]}`);
    if ((await settle()).first.pending) bad.push("measures again what is known");
    runs += 6;
  } catch (e) {
    bad.push((e as Error).message);
  }
  console.log(`${bad.length ? "FAIL" : "ok  "}  directories, measuring`);
  for (const b of bad.slice(0, 8)) console.log(`        ${b}`);
  if (bad.length) failures++;
}
if (!only || "page".includes(only)) {
  // The bundler has a parser of its own, which can refuse what the type checker accepts.
  const error = await buildPage().then(() => "", (e) => (e as Error).message);
  console.log(`${error ? `FAIL  page: ${error}` : "ok    page"}`);
  if (error) failures++;
}

await Deno.remove(tmp, { recursive: true });
console.log("\ncoverage: " + CLASS_NAMES.map((n, i) => `${n} ${classes[i]}`).join(", "));
console.log("coverage: " + Object.entries(seen).map(([k, v]) => `${k} ${v}`).join(", "));
if (treeN) console.log(`MB-tree offsets reproduced for ${treeN} macroblocks, distortion for ${ssdN}`);
if (qpN) console.log(`traced QP offsets put ${(qpNear / qpN * 100).toFixed(2)}% of ${qpN} coded QPs within 1.5 of ratecontrol QP plus offset`);
console.log(`\n${runs} encodes, ${frames} frames, ${mbs} macroblocks checked in ${((performance.now() - t0) / 1000).toFixed(0)} s; ${failures} failing case(s)`);
Deno.exit(failures ? 1 : 0);

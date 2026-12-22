// Per-macroblock numbers that can be laid over the picture.
import { eachBlock, isIntra } from "../src/blocks.ts";
import type { Pic } from "../src/pic.ts";
import { groupBits, mbBits } from "../src/summary.ts";
import type { MbAnalysis, Trace, TraceFrame } from "../src/trace.ts";
import { errorScale } from "../src/y4m.ts";

export interface Layer {
  key: string;
  label: string;
  /** Heading it is listed under. */
  group: string;
  unit: string;
  digits: number;
  /** Has a meaningful zero in the middle, so it is drawn in two hues. */
  signed?: boolean;
  /** The scale starts at the smallest value rather than at zero. */
  floating?: boolean;
  /** What the number means, in a sentence. */
  about: string;
}

/** Everything a picture-only layer may look at. */
export interface LayerInput {
  pic: Pic;
  /** Display position of a picture. */
  displayOf: (id: number) => number;
  display: number;
}

type PicLayer = Layer & { of: (x: LayerInput, mb: number) => number };

const perGroup = (i: number, key: string, label: string, about: string): PicLayer => ({
  key: `bits.${key}`, label, group: "Bits", unit: "bits", digits: 1, about, of: ({ pic }, mb) => groupBits(pic, mb)[i],
});

/** Largest value of `f` over the lists used by the macroblock's motion blocks, NaN for intra. */
function overBlocks(pic: Pic, mb: number, f: (ref: number, mv: number) => number): number {
  let best = NaN;
  if (isIntra(pic.cls[mb])) return best;
  eachBlock(pic, mb, (x, y) => {
    for (let l = 0; l < 2; l++) {
      const r = mb * 8 + l * 4 + (y >> 1) * 2 + (x >> 1);
      if (pic.ref[r] < 0) continue;
      const v = f(r, mb * 64 + l * 32 + (y * 4 + x) * 2);
      if (!(v <= best)) best = v;
    }
  });
  return best;
}

export const PIC_LAYERS: PicLayer[] = [
  { key: "bits", label: "All bits", group: "Bits", unit: "bits", digits: 1, about: "Exact cost of the block in the stream.", of: ({ pic }, mb) => mbBits(pic, mb) },
  perGroup(5, "residual", "Residual", "Bits spent on coefficients."),
  perGroup(3, "mvd", "Motion vectors", "Bits spent on vector differences."),
  perGroup(2, "ref", "Reference choice", "Bits spent on reference indices."),
  perGroup(1, "intra", "Intra modes", "Bits spent on intra prediction modes."),
  perGroup(0, "mode", "Block types", "Bits spent on skip flags, block types, partitions and transform size."),
  perGroup(4, "cbp_qp", "CBP and QP", "Bits spent on the coded block pattern and QP changes."),
  { key: "qp", label: "QP", group: "Decisions", unit: "", digits: 0, floating: true, about: "Luma quantizer of the block.", of: ({ pic }, mb) => pic.qp[mb] },
  {
    key: "coefs", label: "Non-zero coefficients", group: "Decisions", unit: "", digits: 0, about: "Coefficients left after quantization, luma and chroma AC.",
    of: ({ pic }, mb) => {
      let n = 0;
      for (let i = mb * 24; i < mb * 24 + 24; i++) n += pic.nnz[i];
      return n;
    },
  },
  {
    key: "mv", label: "Vector length", group: "Decisions", unit: "px", digits: 1, about: "Longest motion vector in the block.",
    of: ({ pic }, mb) => overBlocks(pic, mb, (_, m) => Math.hypot(pic.mv[m], pic.mv[m + 1]) / 4),
  },
  {
    key: "mvd", label: "Vector difference", group: "Decisions", unit: "px", digits: 1, about: "Largest distance between a vector and its prediction; what mvd pays for.",
    of: ({ pic }, mb) => overBlocks(pic, mb, (_, m) => Math.hypot(pic.mvdS[m], pic.mvdS[m + 1]) / 4),
  },
  {
    key: "refdist", label: "Reference distance", group: "Decisions", unit: "frames", digits: 0, about: "Furthest reference used, in displayed frames.",
    of: ({ pic, displayOf, display }, mb) => overBlocks(pic, mb, (r) => pic.refPic[r] < 0 ? 0 : Math.abs(displayOf(pic.refPic[r]) - display)),
  },
];

export const TRACE_LAYERS: Layer[] = [
  { key: "t.applied", label: "QP offset applied", group: "Encoder trace", unit: "QP", digits: 2, signed: true, about: "Offset x264 added to the frame's QP: AQ, plus MB-tree on reference frames." },
  { key: "t.aq", label: "AQ offset", group: "Encoder trace", unit: "QP", digits: 2, signed: true, about: "Adaptive quantization alone: flat blocks negative, busy blocks positive." },
  { key: "t.tree", label: "MB-tree offset", group: "Encoder trace", unit: "QP", digits: 2, signed: true, about: "MB-tree alone: negative where later frames build on the block." },
  { key: "t.propagate", label: "Inherited cost", group: "Encoder trace", unit: "SATD", digits: 0, about: "Cost later frames are estimated to inherit from the block; what MB-tree works from." },
  { key: "t.intra", label: "Lookahead intra cost", group: "Encoder trace", unit: "SATD", digits: 0, about: "Half-resolution cost of coding the block intra." },
  { key: "t.inter", label: "Lookahead cost", group: "Encoder trace", unit: "SATD", digits: 0, about: "Half-resolution cost of the block's best prediction." },
  { key: "t.margin", label: "Mode decision margin", group: "Encoder trace", unit: "%", digits: 1, about: "How much worse the runner-up mode scored. Near zero, the choice was a coin toss." },
  { key: "t.ssd", label: "Coding error", group: "Encoder trace", unit: "MSE", digits: 1, about: "x264's own squared error against its source before deblocking, luma, per sample in steps of 8 bits." },
  { key: "t.est", label: "Size estimate error", group: "Encoder trace", unit: "bits", digits: 1, signed: true, about: "Bits x264 counted for the block while encoding, minus what it really cost." },
];

/** Relative distance between the two cheapest modes of the last stage that compared any, in percent. */
export function margin(a: MbAnalysis): number {
  for (const row of [a.rd, a.satd]) {
    if (!row) continue;
    let best = Infinity, second = Infinity;
    for (const c of row) {
      if (c < 0) continue;
      if (c < best) second = best, best = c;
      else if (c < second) second = c;
    }
    if (second < Infinity) return best > 0 ? (second / best - 1) * 100 : 0;
  }
  return NaN;
}

/** Fill in the trace's layers for one frame, including any the user added with x264_trace_value. */
export function traceLayers(t: Trace, f: TraceFrame, pic: Pic): { layer: Layer; values: Float32Array }[] {
  const n = pic.n, got = new Map<string, Float32Array>(TRACE_LAYERS.map((l) => [l.key, new Float32Array(n).fill(NaN)]));
  const scale = errorScale(t.bitDepth) / 256;
  const set = (k: string, mb: number, v: number) => got.get(k)![mb] = v;
  for (let mb = 0; mb < n; mb++) {
    const look = t.lookMb(f, mb), an = t.analysisMb(f, mb);
    if (look) {
      set("t.applied", mb, look.applied), set("t.aq", mb, look.aq);
      if (f.look!.keptAsRef) set("t.tree", mb, look.total - look.aq), set("t.propagate", mb, look.propagate);
      if (f.look!.hasCosts) set("t.intra", mb, look.intraCost), set("t.inter", mb, look.interCost);
    }
    if (an) set("t.margin", mb, margin(an)), set("t.ssd", mb, an.ssd[0] * scale);
    set("t.est", mb, t.mbBits(f, mb) - mbBits(pic, mb));
  }
  const out = TRACE_LAYERS.map((layer) => ({ layer, values: got.get(layer.key)! })).filter((l) => l.values.some((v) => !Number.isNaN(v)));
  for (const u of f.layers) {
    const values = t.layerValues(f, u), signed = values.some((v) => v < 0);
    out.push({ layer: { key: `u.${u.name}`, label: u.name, group: "Your layers", unit: "", digits: 2, signed, about: "Written by x264_trace_value." }, values });
  }
  return out;
}

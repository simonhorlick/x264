// Figures of whole streams, and how two of them differ.
import type { Encode } from "./clips.ts";
import { compareSignatures, DIFF_KINDS, signature } from "./diff.ts";
import { Planes, Reconstructor } from "./recon.ts";
import { Decoded, Stream } from "./stream.ts";
import { GROUPS, summarise } from "./summary.ts";
import { meanPsnr, planeSsd, psnr, Y4m } from "./y4m.ts";

/** What the encoder says it is and how it was set. */
export interface About {
  version: string;
  settings: Record<string, string>;
}
export const aboutOf = (s: Stream): About => ({
  version: s.x264 ? `core ${s.x264.core} ${s.x264.version}`.trim() : "unknown", settings: { ...s.x264?.options, "bit depth": String(s.sps!.bitDepth) },
});

/** An encode of which nothing was measured yet. */
export const blank = (stream: string, trace: string | null = null): Encode => ({
  stream, trace, bits: GROUPS.map(() => 0), qp: 0, intra: 0, inter: 0, skip: 0, psnr: [0, 0, 0], ssim: 0, seconds: 0,
});

function add(e: Encode, dec: Decoded, frames: number) {
  const s = summarise(dec);
  if (Math.abs(s.residue) > 1e-3 || !s.closed) throw new Error(`frame ${s.display} of ${e.stream}: the bits do not add up`);
  GROUPS.forEach((g, i) => e.bits[i] += s.bits[g]);
  // The settings string is longer the more is set, which at low rates outweighs what is being measured.
  e.bits[GROUPS.indexOf("overhead")] -= dec.overhead.sei;
  e.qp += s.qp / frames, e.intra += s.intra, e.inter += s.inter, e.skip += s.skip;
}

/** Add up the bits and blocks of one or two streams of the same clip. Returns the macroblocks by kind of difference. */
export function tally(streams: Stream[], encodes: Encode[]): number[] | null {
  const [a, b] = streams, diff = b ? DIFF_KINDS.map(() => 0) : null;
  if (b && a.pics.length !== b.pics.length) throw new Error(`the streams have ${a.pics.length} and ${b.pics.length} frames`);
  for (let f = 0; f < a.pics.length; f++) {
    const decs = streams.map((s) => s.decode(s.order[f], { coefs: !!b }));
    decs.forEach((d, i) => add(encodes[i], d, a.pics.length));
    if (!diff) continue;
    const [x, y] = decs.map((d, i) => signature(d, (id) => streams[i].pics[id].display));
    compareSignatures(x, y).counts.forEach((c, k) => diff[k] += c);
  }
  return diff;
}

/**
 * Mean luma SSIM of a picture the way x264 has it: over windows of 8x8 samples, 4 apart, that lie across the
 * edges of the transform blocks (x264_pixel_ssim_wxh in common/pixel.c).
 */
export function ssim(a: Planes, b: Planes, width: number, height: number): number {
  const w = (width - 2) >> 2, h = (height - 2) >> 2, peak = ((1 << a.depth) - 1) ** 2, c1 = 0.01 ** 2 * peak * 64, c2 = 0.03 ** 2 * peak * 64 * 63;
  /** Sums over the 4x4 blocks of a row: of a, of b, of both squared, and of their product. */
  let above = new Float64Array(w * 4), here = new Float64Array(w * 4), total = 0;
  for (let y = 0; y < h; y++) {
    [above, here] = [here, above];
    here.fill(0);
    for (let j = 0; j < 4; j++) {
      for (let x = 0, i = (2 + y * 4 + j) * a.w + 2; x < w * 4; x++, i++) {
        const p = a.y[i], q = b.y[i], o = x & ~3;
        here[o] += p, here[o + 1] += q, here[o + 2] += p * p + q * q, here[o + 3] += p * q;
      }
    }
    if (!y) continue;
    for (let o = 0; o < (w - 1) * 4; o += 4) {
      const sum = (k: number) => above[o + k] + above[o + k + 4] + here[o + k] + here[o + k + 4];
      const s1 = sum(0), s2 = sum(1), squares = s1 * s1 + s2 * s2;
      total += (2 * s1 * s2 + c1) * (2 * (sum(3) * 64 - s1 * s2) + c2) / ((squares + c1) * (sum(2) * 64 - squares + c2));
    }
  }
  return total / ((w - 1) * (h - 1));
}

/** Compare the pictures a decoder shows with the source. */
export function measureQuality(s: Stream, e: Encode, source: Y4m) {
  const sps = s.sps!, n = s.pics.length, size = sps.width * sps.height, recon = new Reconstructor(s);
  if (source.width !== sps.width || source.height !== sps.height) throw new Error(`the source is ${source.width}x${source.height}, the stream ${sps.width}x${sps.height}`);
  if (source.count < n) throw new Error(`the stream has ${n} frames, the source only ${source.count}`);
  const planes: [number[], number[], number[]] = [[], [], []];
  for (const p of s.pics) {
    const out = recon.picture(p.id), src = source.frame(p.display, sps.bitDepth)!;
    planeSsd(out, src, sps).forEach((ssd, i) => planes[i].push(psnr(ssd, i ? size / 4 : size, sps.bitDepth)));
    e.ssim += ssim(out, src, sps.width, sps.height) / n;
  }
  e.psnr = [meanPsnr(planes[0]), meanPsnr(planes[1]), meanPsnr(planes[2])];
}

// Compares every frame of a stream with the source, on the server.
import { fileSource } from "../src/files.ts";
import { Reconstructor } from "../src/recon.ts";
import { Stream } from "../src/stream.ts";
import { frameSsd, psnr, Y4m } from "../src/y4m.ts";

const BATCH_MS = 100;
const scope = self as unknown as { onmessage: (e: MessageEvent<{ stream: string; source: string }>) => void; postMessage(s: string | null): void };
/** Answers with lines of [picture, luma PSNR, chroma PSNR][], where null stands for infinite, and null at the end. */
scope.onmessage = ({ data }) => {
  using f = Deno.openSync(data.source);
  const y = new Y4m(fileSource(f)), s = new Stream(Deno.readFileSync(data.stream)), recon = new Reconstructor(s), sps = s.sps!, n = sps.width * sps.height;
  let batch: number[][] = [], t0 = performance.now();
  const flush = () => {
    if (batch.length) scope.postMessage(JSON.stringify(batch) + "\n");
    batch = [], t0 = performance.now();
  };
  for (const p of s.pics) {
    const src = y.frame(p.display, sps.bitDepth);
    if (!src) continue;
    const [luma, chroma] = frameSsd(recon.picture(p.id), src, sps), round = (v: number) => Math.round(v * 1e4) / 1e4;
    batch.push([p.id, round(psnr(luma, n, sps.bitDepth)), round(psnr(chroma, n / 2, sps.bitDepth))]);
    if (performance.now() - t0 > BATCH_MS) flush();
  }
  flush();
  scope.postMessage(null);
};

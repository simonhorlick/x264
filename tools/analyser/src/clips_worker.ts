// Encodes one clip at one rate with each configuration, and measures and compares the streams.
import type { Encode, Point } from "./clips.ts";
import { compareSignatures, DIFF_KINDS, signature } from "./diff.ts";
import { Decoded, Stream } from "./stream.ts";
import { GROUPS, summarise } from "./summary.ts";

export interface Side {
  x264: string;
  args: string[];
  /** Files to write, below `dir`. */
  stream: string;
  trace: string | null;
}
export interface Task {
  id: number;
  clip: string;
  /** How much of it is encoded. */
  bytes: number;
  dir: string;
  rate: number;
  sides: Side[];
}
/** What the encoder says it is and how it was set. */
export interface About {
  version: string;
  settings: Record<string, string>;
}
export type Outcome = { id: number; point: Point; about: About[] } | { id: number; error: string };

const last = (s: string) => s.trim().split(/[\r\n]+/).at(-1) ?? "";

async function encode(t: Task, s: Side): Promise<Encode & { data: Uint8Array }> {
  const trace = s.trace && `${t.dir}/${s.trace}`.replace(/\.gz$/, ""), started = performance.now();
  const { success, stderr } = await new Deno.Command(s.x264, {
    args: [...s.args, ...trace ? ["--dump-trace", trace] : [], "-o", `${t.dir}/${s.stream}`, t.clip], stdin: "null", stdout: "null", stderr: "piped",
  }).output();
  const seconds = (performance.now() - started) / 1000, log = new TextDecoder().decode(stderr);
  if (!success) throw new Error(last(log.split("\n").filter((l) => l.includes("[error]")).join("\n")) || last(log) || "x264 failed");
  // "SSIM Mean Y:0.92 (10.98db)" and "PSNR Mean Y:35.3 U:41.2 V:39.8 Avg:36.5 Global:36.4 kb/s:300.1", after the lines per frame type.
  const ssim = /SSIM Mean Y:([\d.]+)/.exec(log), psnr = /PSNR Mean Y:([\d.]+|inf) U:([\d.]+|inf) V:([\d.]+|inf) Avg:\S+ Global:\S+ kb\/s/.exec(log);
  if (!ssim || !psnr) throw new Error("x264 printed no PSNR and SSIM");
  if (trace) {
    const to = await Deno.create(`${trace}.gz`);
    await (await Deno.open(trace)).readable.pipeThrough(new CompressionStream("gzip")).pipeTo(to.writable);
    await Deno.remove(trace);
  }
  const db = (i: number) => psnr[i] === "inf" ? Infinity : +psnr[i];
  return {
    stream: s.stream, trace: s.trace, bits: GROUPS.map(() => 0), qp: 0, intra: 0, inter: 0, skip: 0, psnr: [db(1), db(2), db(3)], ssim: +ssim[1], seconds,
    data: await Deno.readFile(`${t.dir}/${s.stream}`),
  };
}

function add(e: Encode, dec: Decoded, frames: number) {
  const s = summarise(dec);
  if (Math.abs(s.residue) > 1e-3 || !s.closed) throw new Error(`frame ${s.display} of ${e.stream}: the bits do not add up`);
  GROUPS.forEach((g, i) => e.bits[i] += s.bits[g]);
  // The settings string is longer the more is set, which at low rates outweighs what is being measured.
  e.bits[GROUPS.indexOf("overhead")] -= dec.overhead.sei;
  e.qp += s.qp / frames, e.intra += s.intra, e.inter += s.inter, e.skip += s.skip;
}

/** Reads what is going to be encoded, so that the first encoder does not spend its time waiting for the disk. */
async function warm(t: Task) {
  using f = await Deno.open(t.clip);
  const buf = new Uint8Array(1 << 20);
  for (let left = t.bytes; left > 0;) {
    const n = await f.read(buf);
    if (!n) break;
    left -= n;
  }
}

async function run(t: Task): Promise<Outcome> {
  await warm(t);
  const encodes: (Encode & { data?: Uint8Array })[] = [];
  // One after the other, so that both run under about the same load.
  for (const s of t.sides) encodes.push(await encode(t, s));
  const streams = encodes.map((e) => new Stream(e.data!)), [a, b] = streams;
  for (const e of encodes) delete e.data;
  if (b && a.pics.length !== b.pics.length) throw new Error(`the streams have ${a.pics.length} and ${b.pics.length} frames`);
  const diff = b ? DIFF_KINDS.map(() => 0) : null;
  for (let f = 0; f < a.pics.length; f++) {
    const decs = streams.map((s) => s.decode(s.order[f], { coefs: !!b }));
    decs.forEach((d, i) => add(encodes[i], d, a.pics.length));
    if (!diff) continue;
    const [x, y] = decs.map((d, i) => signature(d, (id) => streams[i].pics[id].display));
    compareSignatures(x, y).counts.forEach((c, k) => diff[k] += c);
  }
  return {
    id: t.id, point: { rate: t.rate, a: encodes[0], b: encodes[1] ?? null, diff },
    about: streams.map((s) => ({ version: s.x264 ? `core ${s.x264.core} ${s.x264.version}`.trim() : "unknown", settings: { ...s.x264?.options, "bit depth": String(s.sps!.bitDepth) } })),
  };
}

const scope = self as unknown as { onmessage: (e: MessageEvent<Task>) => void; postMessage(o: Outcome): void };
scope.onmessage = async (e) => {
  try {
    scope.postMessage(await run(e.data));
  } catch (x) {
    scope.postMessage({ id: e.data.id, error: x instanceof Error ? x.message : String(x) });
  }
};

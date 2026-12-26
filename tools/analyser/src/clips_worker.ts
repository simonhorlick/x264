// Encodes one clip at one rate with each configuration, and measures and compares the streams.
import type { Encode, Point } from "./clips.ts";
import { About, aboutOf, blank, tally } from "./measure.ts";
import { Stream } from "./stream.ts";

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
export type { About };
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
    ...blank(s.stream, s.trace), psnr: [db(1), db(2), db(3)], ssim: +ssim[1], seconds,
    data: await Deno.readFile(`${t.dir}/${s.stream}`),
  };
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
  const streams = encodes.map((e) => new Stream(e.data!));
  for (const e of encodes) delete e.data;
  const diff = tally(streams, encodes);
  return {
    id: t.id, point: { rate: t.rate, a: encodes[0], b: encodes[1] ?? null, diff },
    about: streams.map(aboutOf),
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

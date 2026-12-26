// Serves the page on this machine, with files already open.
//   deno task web [--port 8264] [--host 127.0.0.1] a.264 [b.264] [a.x264t] [source.y4m]
//   deno task web [...] <directory written by "deno task clips">
//   deno task web [...] [--source <directory with .y4m files>]... [--jobs <n>] <directory of streams> <another, to compare>
import { join } from "node:path";
import { CLIPS, type Results } from "../src/clips.ts";
import { Directories } from "../src/dirs.ts";
import { buildPage } from "../scripts/build.ts";

let port = 8264, hostname = "127.0.0.1", jobs = Math.ceil(navigator.hardwareConcurrency / 3);
const sources: string[] = [];
const files: string[] = [];
for (let i = 0; i < Deno.args.length; i++) {
  const a = Deno.args[i];
  if (a === "--port") port = +Deno.args[++i];
  else if (a === "--host") hostname = Deno.args[++i];
  else if (a === "--source") sources.push(Deno.args[++i]);
  else if (a === "--jobs") jobs = Math.max(1, +Deno.args[++i] || 1);
  else if (a.startsWith("-")) {
    console.error(`unknown option ${a}`);
    Deno.exit(1);
  } else files.push(a);
}
for (const f of [...files, ...sources]) await Deno.stat(f).catch(() => (console.error(`${f} cannot be read`), Deno.exit(1)));

/** Where measurements and videos are kept. */
const CACHE = join(Deno.env.get("XDG_CACHE_HOME") ?? join(Deno.env.get("HOME") ?? ".", ".cache"), "x264-analyser");

/** A file to serve, up to `bytes` if given. */
interface Served {
  path: string;
  bytes?: number;
}
let globals: Record<string, unknown> = {}, find: (path: string) => Promise<Served | { text: string } | null>;

const directories = files.filter((f) => Deno.statSync(f).isDirectory).length;
if (directories === 2 && files.length === 2) {
  const dirs = new Directories(files[0], files[1], { sources: sources.length ? sources : [CLIPS], cache: CACHE, jobs });
  // Start measuring now, not when somebody looks.
  const { pending, clips, skipped } = await dirs.results();
  console.log(`${clips.length} clips measured before, ${pending} pairs of streams to measure, ${skipped.length} files left out`);
  globals = { CLIPS: { results: "clips/results.json", files: "clips/", sources: "source/", quality: "quality/", playable: "playable/" } };
  find = async (path) => {
    const name = path.slice(path.indexOf("/") + 1);
    if (path === "clips/results.json") return { text: JSON.stringify(await dirs.results()) };
    if (path.startsWith("source/")) return await dirs.source(name);
    const stream = path.startsWith("clips/") ? await dirs.stream(name) : null;
    return stream === null ? null : { path: stream };
  };
} else if (directories && files.length > 1) {
  console.error("give one directory with results, or two directories of streams");
  Deno.exit(1);
} else if (directories) {
  const dir = files[0].replace(/[\\/]+$/, ""), results = `${dir}/results.json`;
  // Read each time, as a run may still be adding clips.
  const read = async (): Promise<Results> => JSON.parse(await Deno.readTextFile(results));
  await read().catch(() => (console.error(`${files[0]} has no results.json; "deno task clips" writes one. To compare streams made otherwise, give two directories`), Deno.exit(1)));
  globals = { CLIPS: { results: "clips/results.json", files: "clips/", sources: "source/", quality: "quality/", playable: "playable/" } };
  // Only what the results name is served.
  find = async (path) => {
    if (path === "clips/results.json") return { path: results };
    const { clips } = await read(), name = path.slice(path.indexOf("/") + 1);
    if (path.startsWith("source/")) return clips.find((c) => c.name === name)?.source ?? null;
    const known = path.startsWith("clips/") && clips.some((c) => c.points.some((p) => [p.a, p.b].some((e) => e && (e.stream === name || e.trace === name))));
    return known ? { path: `${dir}/${name}` } : null;
  };
} else {
  if (files.length) globals = { PRELOAD: files.map((f, i) => ({ name: f.split(/[\\/]/).pop(), url: `file/${i}` })) };
  // Only the files named on the command line are served, by their number.
  find = (path) => {
    const f = files[Number(/^file\/(\d+)$/.exec(path)?.[1] ?? NaN)];
    return Promise.resolve(f ? { path: f } : null);
  };
}

/** How the frames of a stream compare with the source, by stream and source as they were when measured. */
const measured = new Map<string, string>();
let measuring = 0;
const MEASURING = Math.max(1, Math.min(jobs, 4)), turns: (() => void)[] = [];

/** Compares a stream with its source here, where both are, and sends a line for every few frames as they are done. */
async function quality(clip: string, stream: string): Promise<Response | null> {
  const [s, y] = [await find(`clips/${stream}`), await find(`source/${clip}`)];
  if (!s || !y || "text" in s || "text" in y) return null;
  const stamp = async (p: string) => { const i = await Deno.stat(p); return `${p} ${i.size} ${i.mtime?.getTime()}`; };
  const key = `${await stamp(s.path)} ${await stamp(y.path)}`, headers = { "content-type": "application/x-ndjson", "cache-control": "no-store" }, known = measured.get(key);
  if (known !== undefined) return new Response(known, { headers });
  let stop = () => {};
  return new Response(new ReadableStream<Uint8Array>({
    async start(to) {
      let gone = false, text = "";
      stop = () => gone = true;
      if (measuring >= MEASURING) await new Promise<void>((r) => turns.push(r));
      measuring++;
      const w = new Worker(new URL("./quality_worker.ts", import.meta.url), { type: "module" });
      let done = false;
      const over = () => {
        done = true;
        w.terminate(), measuring--, turns.shift()?.();
      };
      stop = () => {
        if (!done) over();
      };
      if (gone) return stop();
      w.onmessage = (e: MessageEvent<string | null>) => {
        if (done) return;
        if (e.data === null) return measured.set(key, text), over(), to.close();
        text += e.data;
        to.enqueue(new TextEncoder().encode(e.data));
      };
      w.onerror = (e) => {
        e.preventDefault();
        if (done) return;
        over(), to.error(new Error(e.message));
      };
      w.postMessage({ stream: s.path, source: y.path });
    },
    cancel: () => stop(),
  }), { headers });
}

/** The bytes a request asks for, from the first up to but without the last. Null if all, or in a way not known here. */
function rangeOf(req: Request, size: number): [number, number] | null {
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
  return m && +m[1] < size ? [+m[1], m[2] ? Math.min(size, +m[2] + 1) : size] : null;
}

/** The first `n` bytes. */
function first(n: number): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream({
    transform(b, to) {
      if (b.length) to.enqueue(b.subarray(0, n));
      if ((n -= b.length) <= 0) to.terminate();
    },
  });
}

const videos = new Map<string, Promise<string>>();
/** Room for videos of sources. The ones made first go first. */
const VIDEO_BYTES = 4e9;
async function tidy(keep: string) {
  const all: { path: string; size: number; at: number }[] = [];
  for await (const e of Deno.readDir(CACHE)) {
    if (!e.name.endsWith(".mp4") || e.name.endsWith(".new.mp4")) continue;
    const path = join(CACHE, e.name), s = await Deno.stat(path).catch(() => null);
    if (s && path !== keep) all.push({ path, size: s.size, at: s.mtime?.getTime() ?? 0 });
  }
  let room = VIDEO_BYTES;
  for (const v of all.sort((x, y) => y.at - x.at)) if ((room -= v.size) < 0) await Deno.remove(v.path).catch(() => {});
}

/** The first `frames` frames of a source as a video that looks like it but is small enough to play over a network. Made once and kept. */
async function playable(clip: string, frames: number): Promise<Response | null> {
  const y = await find(`source/${clip}`);
  if (!y || "text" in y || !(frames > 0)) return null;
  const { size, mtime } = await Deno.stat(y.path), key = `${y.path} ${size} ${mtime?.getTime()} ${frames}`;
  const make = async () => {
    const name = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    // Another server may be making the same one.
    const to = join(CACHE, `${name}.mp4`), half = `${to}.${crypto.randomUUID()}.new.mp4`;
    if (await Deno.stat(to).catch(() => null)) return to;
    await Deno.mkdir(CACHE, { recursive: true });
    using f = await Deno.open(y.path);
    const head = new Uint8Array(256), hd = Number(/ H(\d+)/.exec(new TextDecoder().decode(head.subarray(0, await f.read(head) ?? 0)))?.[1]) > 704;
    // Colours are tagged the way the page converts those of the streams.
    const r = await new Deno.Command(Deno.env.get("FFMPEG") ?? "ffmpeg", {
      args: ["-v", "error", "-y", "-i", y.path, "-frames:v", String(frames), "-an", "-c:v", "libx264", "-preset", "superfast", "-crf", "10", "-g", "50", "-pix_fmt", "yuv420p",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", hd ? "bt709" : "smpte170m", "-color_range", "tv", "-movflags", "+faststart", half],
      stdin: "null", stdout: "null", stderr: "piped",
    }).output();
    try {
      if (!r.success) throw new Error(new TextDecoder().decode(r.stderr).trim().split("\n").pop() || "ffmpeg failed");
      await Deno.rename(half, to);
    } finally {
      await Deno.remove(half).catch(() => {});
    }
    await tidy(to);
    return to;
  };
  // Only what is being made is shared: a finished one is found by its name, unless it had to go.
  if (!videos.has(key)) videos.set(key, make().finally(() => videos.delete(key)));
  return new Response((await Deno.open(await videos.get(key)!)).readable, { headers: { "content-type": "video/mp4", "cache-control": "no-store" } });
}

const page = await buildPage(globals);
Deno.serve({ port, hostname, onListen: (a) => console.log(`http://${hostname}:${a.port}/`) }, async (req) => {
  const path = decodeURIComponent(new URL(req.url).pathname.slice(1));
  if (!path) return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
  const q = /^quality\/([^/]+)\/(.+)$/.exec(path);
  if (q) return await quality(q[1], q[2]).catch((e) => (console.error(`${path}: ${e.message}`), null)) ?? new Response("Not found", { status: 404 });
  if (path.startsWith("playable/")) {
    const frames = Number(new URL(req.url).searchParams.get("frames"));
    return await playable(path.slice(9), frames).catch((e) => {
      console.error(`${path}: ${e.message}`);
      return new Response(e.message, { status: 500 });
    }) ?? new Response("no such source", { status: 404 });
  }
  const s = await find(path).catch((e) => (console.error(`${path}: ${e.message}`), null));
  if (s && "text" in s) return new Response(s.text, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const f = s && await Deno.open(s.path).catch(() => null);
  if (!s || !f) return new Response("Not found", { status: 404 });
  const headers = { "content-type": "application/octet-stream", "cache-control": "no-store", "accept-ranges": "bytes" };
  const size = Math.min((await f.stat()).size, s.bytes ?? Infinity), range = rangeOf(req, size);
  if (!range) return new Response(s.bytes === undefined ? f.readable : f.readable.pipeThrough(first(s.bytes)), { headers });
  const [from, to] = range;
  await f.seek(from, Deno.SeekMode.Start);
  return new Response(f.readable.pipeThrough(first(to - from)), { status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to - 1}/${size}` } });
});

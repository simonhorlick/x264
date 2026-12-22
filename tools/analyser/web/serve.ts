// Serves the page on this machine, with files already open.
//   deno task web [--port 8264] [--host 127.0.0.1] a.264 [b.264] [a.x264t] [source.y4m]
//   deno task web [...] <directory written by "deno task clips">
import type { Results } from "../src/clips.ts";
import { buildPage } from "../scripts/build.ts";

let port = 8264, hostname = "127.0.0.1";
const files: string[] = [];
for (let i = 0; i < Deno.args.length; i++) {
  const a = Deno.args[i];
  if (a === "--port") port = +Deno.args[++i];
  else if (a === "--host") hostname = Deno.args[++i];
  else if (a.startsWith("-")) {
    console.error(`unknown option ${a}`);
    Deno.exit(1);
  } else files.push(a);
}
for (const f of files) await Deno.stat(f).catch(() => (console.error(`${f} cannot be read`), Deno.exit(1)));

/** A file to serve, up to `bytes` if given. */
interface Served {
  path: string;
  bytes?: number;
}
let globals: Record<string, unknown> = {}, find: (path: string) => Promise<Served | null>;

if (files.length === 1 && (await Deno.stat(files[0])).isDirectory) {
  const dir = files[0].replace(/[\\/]+$/, ""), results = `${dir}/results.json`;
  // Read each time, as a run may still be adding clips.
  const read = async (): Promise<Results> => JSON.parse(await Deno.readTextFile(results));
  await read().catch(() => (console.error(`${files[0]} has no results.json; "deno task clips" writes one`), Deno.exit(1)));
  globals = { CLIPS: { results: "clips/results.json", files: "clips/", sources: "source/" } };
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

const page = await buildPage(globals);
Deno.serve({ port, hostname, onListen: (a) => console.log(`http://${hostname}:${a.port}/`) }, async (req) => {
  const path = decodeURIComponent(new URL(req.url).pathname.slice(1));
  if (!path) return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
  const s = await find(path).catch(() => null), f = s && await Deno.open(s.path).catch(() => null);
  if (!s || !f) return new Response("Not found", { status: 404 });
  const headers = { "content-type": "application/octet-stream", "cache-control": "no-store", "accept-ranges": "bytes" };
  const size = Math.min((await f.stat()).size, s.bytes ?? Infinity), range = rangeOf(req, size);
  if (!range) return new Response(s.bytes === undefined ? f.readable : f.readable.pipeThrough(first(s.bytes)), { headers });
  const [from, to] = range;
  await f.seek(from, Deno.SeekMode.Start);
  return new Response(f.readable.pipeThrough(first(to - from)), { status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to - 1}/${size}` } });
});

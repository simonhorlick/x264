// Serves the page on this machine, with files already open.
//   deno task web [--port 8264] [--host 127.0.0.1] a.264 [b.264] [a.x264t] [source.y4m]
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

// Only the files named on the command line are served, by their number.
const page = await buildPage(files.length ? { PRELOAD: files.map((f, i) => ({ name: f.split(/[\\/]/).pop(), url: `file/${i}` })) } : {});
Deno.serve({ port, hostname, onListen: (a) => console.log(`http://${hostname}:${a.port}/`) }, async (req) => {
  const { pathname } = new URL(req.url), m = /^\/file\/(\d+)$/.exec(pathname);
  if (pathname === "/") return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
  if (!m || !files[+m[1]]) return new Response("Not found", { status: 404 });
  const f = await Deno.open(files[+m[1]]);
  return new Response(f.readable, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
});

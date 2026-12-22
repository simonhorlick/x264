// Bundles the web page into a single HTML file that also works from a local disk.
//   deno task build [--example a.264[,b.264,a.x264t,...]] [--open] [--fragment] [-o out.html]
// --example puts small files inside the page, --open shows them from the start, --fragment leaves out <html> and <head> for hosts that add their own.
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url))), web = join(root, "web");

async function bundle(entry: string): Promise<string> {
  const r = await new Deno.Command(Deno.execPath(), {
    args: ["bundle", "--quiet", "--platform", "browser", "--minify", "--config", join(root, "deno.json"), join(web, entry)], stdout: "piped", stderr: "piped",
  }).output();
  if (!r.success) throw new Error(`bundling ${entry} failed:\n${new TextDecoder().decode(r.stderr)}`);
  // A closing tag in a string would end the script element it is put into.
  return new TextDecoder().decode(r.stdout).replaceAll("</script", "<\\/script");
}

export async function gzip(data: Uint8Array): Promise<string> {
  const z = new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  let s = "";
  for (let i = 0; i < z.length; i += 0x8000) s += String.fromCharCode(...z.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The page as one string. `globals` become variables that the app looks for. */
export async function buildPage(globals: Record<string, unknown> = {}, fragment = false): Promise<string> {
  const [html, css, app, worker] = await Promise.all([Deno.readTextFile(join(web, "index.html")), Deno.readTextFile(join(web, "style.css")), bundle("app.ts"), bundle("worker.ts")]);
  const vars = Object.entries(globals).map(([k, v]) => `window.${k}=${JSON.stringify(v).replaceAll("<", "\\u003c")};`).join("");
  const scripts = `<script type="text/x-worker" id="worker-source">${worker}</script>\n${vars ? `<script>${vars}</script>\n` : ""}<script type="module">${app}</script>`;
  // Functions, as "$" means something in a replacement string.
  const page = html.replace("/*STYLE*/", () => css).replace("<!--SCRIPTS-->", () => scripts);
  if (fragment) return page;
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n` +
    page.replace("\n<div class=\"app\">", () => "</head>\n<body>\n<div class=\"app\">") + "</body>\n</html>\n";
}

if (import.meta.main) {
  let out = join(root, "dist", "analyser.html"), fragment = false, open = false, files: string[] = [];
  for (let i = 0; i < Deno.args.length; i++) {
    const a = Deno.args[i];
    if (a === "-o") out = Deno.args[++i];
    else if (a === "--fragment") fragment = true;
    else if (a === "--open") open = true;
    else if (a === "--example") files = Deno.args[++i].split(",");
    else throw new Error(`unknown argument ${a}`);
  }
  const carried = await Promise.all(files.map(async (f) => ({ name: basename(f), gz: await gzip(await Deno.readFile(f)) })));
  const page = await buildPage(files.length ? { [open ? "PRELOAD" : "EXAMPLE"]: carried } : {}, fragment);
  await Deno.mkdir(dirname(out), { recursive: true });
  await Deno.writeTextFile(out, page);
  console.log(`${out}: ${(page.length / 1024).toFixed(0)} KiB`);
}

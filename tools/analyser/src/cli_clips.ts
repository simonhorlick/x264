import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Clip, clipBdRate, clipTimeChange, Config, differing, kbps, mean, Point, rateLabel, Results, RESULTS_VERSION, sizeChange, sizeClass, spread,
} from "./clips.ts";
import type { About, Outcome, Task } from "./clips_worker.ts";
import { ByteSource, Y4m } from "./y4m.ts";

const CLIPS = "/mnt/pool/testclips";
const USAGE = `usage: clips -o <dir> [options] [clip.y4m or directory ...]
Encodes every clip at several rates with one configuration, or with two to compare them, and
writes the results where "deno task web <dir>" shows them. Clips default to ${CLIPS}.
What is already in <dir> and was made the same way is kept, so a run can be stopped and resumed.
  --a <options>         x264 options of configuration A, as one argument
  --b <options>         x264 options of configuration B
  --x264 <file>         encoder (default: $X264, or the one built in this tree)
  --x264-b <file>       encoder of configuration B, if another
  --crf <list>          rates (default 22,27,32,37); or --qp <list>, or --bitrate <list> in kb/s
  --frames <n>          frames of each clip, 0 for all (default 1000)
  --only <text>         clips whose name contains one of these, separated by commas
  --max-height <n>      leave out larger pictures
  --jobs <n>            clips encoded at a time (default: a third of the processors)
  --no-trace            do not keep what x264 was thinking, which is most of what is stored`;

function fail(msg: string): never {
  console.error(msg);
  Deno.exit(2);
}

const args = [...Deno.args];
if (args.includes("--help") || args.includes("-h")) console.log(USAGE), Deno.exit(0);
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  return args.splice(i, 2)[1] ?? fail(`${name} needs a value`);
};
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 && !!args.splice(i, 1);
};
const count = (name: string, byDefault: number) => {
  const v = Number(opt(name) ?? byDefault);
  return Number.isInteger(v) && v >= 0 ? v : fail(`${name} needs a whole number`);
};

// Values first: the options of x264 look like ours.
const optsA = opt("--a") ?? "", optsB = opt("--b"), exeA = opt("--x264") ?? Deno.env.get("X264") ?? fileURLToPath(new URL("../../../x264", import.meta.url)), exeB = opt("--x264-b");
const out = resolve(opt("-o") ?? fail(USAGE)), only = opt("--only")?.split(","), frames = count("--frames", 1000), maxHeight = count("--max-height", 0);
const jobs = Math.max(1, count("--jobs", Math.ceil(navigator.hardwareConcurrency / 3))), traces = !flag("--no-trace");
const given = (["crf", "qp", "bitrate"] as const).map((m) => [m, opt(`--${m}`)] as const).filter(([, v]) => v !== undefined);
if (given.length > 1) fail("give one of --crf, --qp and --bitrate");
const [mode, list] = given[0] ?? ["crf", "22,27,32,37"], rates = [...new Set(list!.split(",").map(Number))].sort((a, b) => a - b);
if (!rates.length || rates.some((r) => !(r >= 0))) fail(`--${mode} needs numbers separated by commas`);
const stray = args.find((a) => a.startsWith("-"));
if (stray) fail(`unknown option ${stray}\n${USAGE}`);
for (const o of [optsA, optsB ?? ""]) if (/(^|\s)(--(crf|qp|bitrate|frames|output|dump-trace)|-[oBq])(?![\w-])/.test(o)) fail(`"${o}": rates, frames and files are set for all encodes alike`);

const words = (s: string) => s.split(/\s+/).filter((x) => x);

interface Encoder {
  path: string;
  options: string;
  /** Changes when the file does. */
  id: string;
  traces: boolean;
}
async function encoder(path: string, options: string): Promise<Encoder> {
  const at = path.includes("/") ? resolve(path) : path;
  try {
    const st = path.includes("/") ? await Deno.stat(at) : null;
    const help = new TextDecoder().decode((await new Deno.Command(at, { args: ["--fullhelp"], stdout: "piped", stderr: "null" }).output()).stdout);
    return { path: at, options, id: `${at} ${st?.size} ${st?.mtime?.getTime()}`, traces: help.includes("--dump-trace") };
  } catch (e) {
    fail(`cannot run ${at}: ${(e as Error).message}`);
  }
}
const encoders = [await encoder(exeA, optsA)];
if (optsB !== undefined || exeB) encoders.push(await encoder(exeB ?? exeA, optsB ?? ""));
if (traces) for (const e of encoders) if (!e.traces) console.error(`${e.path} has no --dump-trace, so there will be no traces from it`);

// ---------- clips ----------

interface Found extends Omit<Clip, "points"> {
  /** Changes when the file does. */
  id: string;
}
function inspect(path: string): Found {
  const f = Deno.openSync(path);
  try {
    const { size, mtime } = f.statSync();
    const src: ByteSource = {
      size,
      read(offset, length) {
        const b = new Uint8Array(length);
        f.seekSync(offset, Deno.SeekMode.Start);
        return b.subarray(0, f.readSync(b) ?? 0);
      },
    };
    const y = new Y4m(src), n = frames ? Math.min(frames, y.count) : y.count;
    if (y.interlaced) throw new Error("interlaced");
    if (!n) throw new Error("holds no whole frame");
    return {
      name: basename(path).replace(/\.y4m$/, ""), width: y.width, height: y.height, fps: y.fps, frames: n, total: y.count, source: { path, bytes: y.length(n) }, id: `${size} ${mtime?.getTime()} ${n}`,
    };
  } finally {
    f.close();
  }
}

const paths: string[] = [];
for (const p of args.length ? args : [CLIPS]) {
  const st = await Deno.stat(p).catch(() => fail(`${p} cannot be read`));
  if (!st.isDirectory) paths.push(resolve(p));
  else for await (const e of Deno.readDir(p)) if (e.name.endsWith(".y4m")) paths.push(resolve(p, e.name));
}
paths.sort((a, b) => basename(a) < basename(b) ? -1 : 1);

const clips: (Clip & Found)[] = [], skipped: Results["skipped"] = [];
for (const p of paths) {
  const name = basename(p).replace(/\.y4m$/, "");
  if (only && !only.some((o) => name.includes(o))) continue;
  try {
    const c = inspect(p);
    if (maxHeight && c.height > maxHeight) continue;
    if (clips.some((x) => x.name === name)) throw new Error("another clip has the same name");
    clips.push({ ...c, points: [] });
  } catch (e) {
    skipped.push({ name, reason: (e as Error).message });
  }
}
for (const s of skipped) console.log(`skipping ${s.name}: ${s.reason}`);
if (!clips.length) fail("no clips to encode");

// ---------- encoding ----------

const RESULTS = join(out, "results.json");
await Deno.mkdir(out, { recursive: true });
if (![...Deno.readDirSync(out)].every((e) => e.isDirectory || e.name.startsWith("results.json"))) fail(`${out} holds other files; choose an empty directory`);

const configs: Config[] = encoders.map((e) => ({ x264: e.path, options: e.options, version: "", settings: {} }));
async function save(name: string, data: unknown) {
  // Never leave half a file: the page may be reading, and the next run trusts what is there.
  await Deno.writeTextFile(`${name}.new`, JSON.stringify(data));
  await Deno.rename(`${name}.new`, name);
}
const store = () => save(RESULTS, {
  version: RESULTS_VERSION, made: new Date().toISOString(), configs, mode, rates, skipped,
  clips: clips.filter((c) => c.points.length).map(({ id: _, ...c }) => ({ ...c, points: c.points.sort((a, b) => a.rate - b.rate) })),
} satisfies Results);

interface Job {
  clip: Clip & Found;
  rate: number;
  task: Task;
  /** Where the outcome is kept, and what it depends on. */
  file: string;
  key: string;
  /** Macroblocks in a frame. */
  weight: number;
}
const queue: Job[] = [];
for (const clip of clips) {
  for (const rate of rates) {
    const base = `${clip.name}/${mode}${rate}`;
    queue.push({
      clip, rate, file: join(out, `${base}.json`), weight: Math.ceil(clip.width / 16) * Math.ceil(clip.height / 16),
      key: JSON.stringify([RESULTS_VERSION, clip.source!.path, clip.id, encoders.map((e) => [e.id, words(e.options)]), traces]),
      task: {
        id: queue.length, clip: clip.source!.path, bytes: clip.source!.bytes, dir: out, rate,
        sides: encoders.map((e, i) => ({
          // Frame threads make x264's decisions depend on timing, so there is one unless asked otherwise.
          x264: e.path, args: ["--threads", "1", ...words(e.options), `--${mode}`, String(rate), "--frames", String(clip.frames), "--psnr", "--ssim", "--no-progress"],
          stream: `${base}-${"ab"[i]}.264`, trace: traces && e.traces ? `${base}-${"ab"[i]}.x264t.gz` : null,
        })),
      },
    });
  }
  await Deno.mkdir(join(out, clip.name), { recursive: true });
}

function finish(job: Job, point: Point, about: About[]) {
  job.clip.points.push(point);
  about.forEach((a, i) => configs[i].version ||= (configs[i].settings = a.settings, a.version));
}

let done = 0;
const todo: Job[] = [];
for (const job of queue) {
  const old = await Deno.readTextFile(job.file).then(JSON.parse, () => null);
  if (old?.key !== job.key) todo.push(job);
  else finish(job, old.point, old.about), done++;
}
if (done) console.log(`${done} of ${queue.length} were done before`);

// The largest first, so that no long job is left for the end. Memory goes with the picture size,
// so large pictures count for more than one job.
todo.sort((a, b) => b.weight * b.clip.frames - a.weight * a.clip.frames);
const ROOM = jobs * 8160;
let running = 0, used = 0, failures = 0;
const t0 = performance.now(), idle: Worker[] = [];
/** Writes of the results so far, one after the other. */
let saving = Promise.resolve();
await new Promise<void>((resolve) => {
  const next = () => {
    if (!running && !todo.length) return resolve();
    while (running < jobs) {
      const i = todo.findIndex((j) => !running || used + j.weight <= ROOM);
      if (i < 0) break;
      start(todo.splice(i, 1)[0]);
    }
  };
  const start = (job: Job) => {
    const w = idle.pop() ?? new Worker(new URL("./clips_worker.ts", import.meta.url), { type: "module" });
    running++, used += job.weight;
    const over = async (o: Outcome) => {
      const at = rateLabel({ mode }, job.rate), name = `[${String(++done).padStart(String(queue.length).length)}/${queue.length}] ${job.clip.name} ${at}`;
      if ("error" in o) {
        failures++;
        skipped.push({ name: job.clip.name, reason: `${at}: ${o.error}` });
        console.log(`${name}: FAILED, ${o.error}`);
      } else {
        await save(job.file, { key: job.key, point: o.point, about: o.about });
        finish(job, o.point, o.about);
        const { a, b } = o.point;
        console.log(`${name}: ${kbps(job.clip, a).toFixed(1)} kb/s, ${a.psnr[0].toFixed(2)} dB` +
          (b ? `; B ${sizeChange(o.point).toFixed(2)}%, ${(b.psnr[0] - a.psnr[0]).toFixed(3)} dB, ${differing(o.point).toFixed(1)}% of blocks differ` : ""));
      }
      running--, used -= job.weight;
      if (job.clip.points.length === rates.length) saving = saving.then(store);
      next();
    };
    w.onmessage = (e: MessageEvent<Outcome>) => {
      idle.push(w);
      over(e.data);
    };
    // Out of memory, say. The other clips can still be done.
    w.onerror = (e) => {
      e.preventDefault();
      w.terminate();
      over({ id: job.task.id, error: e.message || "the worker crashed" });
    };
    w.postMessage(job.task);
  };
  next();
});
for (const w of idle) w.terminate();
await saving;
await store();

// ---------- summary ----------

const whole = clips.filter((c) => c.points.length === rates.length);
if (encoders.length > 1 && whole.length) {
  const f = (v: number, d = 2) => (Number.isNaN(v) ? "-" : `${v > 0 ? "+" : ""}${v.toFixed(d)}`).padStart(9);
  const cells = (l: Clip[], of: (f: (c: Clip) => number) => number) =>
    f(of((c) => clipBdRate(c, "psnr"))) + f(of((c) => clipBdRate(c, "ssim"))) + f(of((c) => mean(c.points.map(sizeChange)))) + f(of(clipTimeChange), 1) + (l.length > 1 ? `  (${l.length} clips)` : "");
  const wide = Math.max(...whole.map((c) => c.name.length), 12) + 2;
  console.log(`\n${"".padEnd(wide)}  BD-PSNR  BD-SSIM   size %   time %`);
  for (const c of whole) console.log(c.name.padEnd(wide) + cells([c], (f) => f(c)));
  const classes = Map.groupBy([...whole].sort((a, b) => a.width * a.height - b.width * b.height), (c) => sizeClass(c.width, c.height));
  for (const [name, l] of [...classes.size > 1 ? classes : [], ["all", whole] as [string, Clip[]]]) console.log(name.padEnd(wide) + cells(l, (f) => mean(l.map(f))));
  const s = spread(whole.map((c) => clipBdRate(c, "psnr")));
  if (s.n) console.log(`BD-rate on luma PSNR: median ${f(s.median).trim()}%, from ${f(s.min).trim()}% to ${f(s.max).trim()}%, better in ${s.below} of ${s.n}`);
}
console.log(`\n${RESULTS}: ${whole.length} clips in ${((performance.now() - t0) / 1000).toFixed(0)} s${failures ? `, ${failures} failed` : ""}\nTo look at them: deno task web ${out}`);
Deno.exit(failures ? 1 : 0);

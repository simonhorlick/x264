// Two directories of encodes as a comparison: finds which streams belong together and measures them
// in the background, giving the same kind of results as cli_clips.ts.
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { Clip, Point, rateLabel, Results, RESULTS_VERSION } from "./clips.ts";
import type { PairOutcome, PairTask } from "./dirs_worker.ts";
import { splitAnnexB, unescape } from "./nal.ts";
import { parseSeiX264 } from "./params.ts";

/** Part of what outcomes are kept under. To be raised when they are measured differently. */
const MEASURE_VERSION = 1;

export type Mode = Results["mode"];
export interface Rate {
  mode: Mode;
  value: number;
}

const EXTENSION = /\.(264|h264|avc)$/i;

/** What the name of an encode says besides its rate: the clip, and the words before and after that. */
export interface Name {
  clip: string;
  before: string;
  after: string;
}
export function readName(file: string, clips: Iterable<string>): Name | null {
  const name = file.replace(EXTENSION, "");
  let best: Name | null = null;
  for (const clip of clips) {
    // The longest that fits: foreman_cif_15fps is not foreman_cif.
    if (best && clip.length <= best.clip.length) continue;
    for (let i = name.indexOf(clip); i >= 0; i = name.indexOf(clip, i + 1)) {
      const before = name.slice(0, i), after = name.slice(i + clip.length);
      if (/[a-z0-9]$/i.test(before) || /^[a-z0-9]/i.test(after)) continue;
      best = { clip, before: words(before), after: words(after) };
      break;
    }
  }
  return best;
}
const RATE = /(?<![a-z0-9])(crf|qp|bitrate)[-_=]?(\d+(?:\.\d+)?)(?![a-z0-9])/i;
const words = (s: string) => s.replace(RATE, "").split(/[^a-z0-9.]+/i).filter((w) => w).join("-");

/**
 * The rate setting, from the name or else from the settings x264 leaves in the stream. The name comes first
 * because CRFs are often tuned to match the size of another encode, which keeps the name of the one it is for.
 */
export function readRate(file: string, options: Record<string, string> | undefined): Rate | null {
  // Without the extension, which would pass for decimals.
  const m = RATE.exec(file.replace(EXTENSION, ""));
  if (m) return { mode: m[1].toLowerCase() as Mode, value: Number(m[2]) };
  const mode = ({ crf: "crf", cqp: "qp", abr: "bitrate", cbr: "bitrate", "2pass": "bitrate" } as Record<string, Mode>)[options?.rc ?? ""];
  return mode && options![mode] ? { mode, value: Number(options![mode]) } : null;
}

export interface Encoded extends Name {
  file: string;
  rate: Rate;
}
export interface Pair<T extends Encoded = Encoded> {
  /** The clip, with what else its encodes are called if there is more than one kind of them. */
  name: string;
  a: T;
  b: T;
}

/**
 * Put together what is the same clip at the same rate. If there are several, as for some presets, their names
 * decide: all of it, or only what follows the clip, as what comes before is often a label for the encoder.
 * What is the only one left on either side needs no such likeness. Also returns what found no partner.
 */
export function pairUp<T extends Encoded>(a: T[], b: T[]): { pairs: Pair<T>[]; alone: T[] } {
  const pairs: (Pair<T> & { kind: string })[] = [], left = [new Set(a), new Set(b)];
  const alike: ((x: T) => string)[] = [(x) => `${x.before}/${x.after}`, (x) => x.after, () => ""];
  const called: ((x: T) => string)[] = [(x) => [x.before, x.after].filter((w) => w).join("-"), (x) => x.after, () => ""];
  alike.forEach((key, i) => {
    const [ga, gb] = left.map((l) => Map.groupBy(l, (x) => `${x.clip}/${rateLabel(x.rate, x.rate.value)}/${key(x)}`));
    for (const [k, [x, ...more]] of ga) {
      const y = gb.get(k);
      if (more.length || y?.length !== 1) continue;
      pairs.push({ name: x.clip, kind: called[i](x), a: x, b: y[0] });
      left[0].delete(x), left[1].delete(y[0]);
    }
  });
  for (const l of Map.groupBy(pairs, (p) => p.name).values()) {
    if (new Set(l.map((p) => p.kind)).size > 1) for (const p of l) if (p.kind) p.name += `-${p.kind}`;
  }
  return { pairs, alone: left.flatMap((l) => [...l]) };
}

/** Settings that are the same in all of the streams. */
function common(all: Record<string, string>[]): Record<string, string> {
  return Object.fromEntries(Object.entries(all[0] ?? {}).filter(([k, v]) => all.every((s) => s[k] === v)));
}

interface Found extends Encoded {
  side: 0 | 1;
  path: string;
  /** Changes when the file does. */
  id: string;
}
interface Job {
  key: string;
  task: PairTask;
  /** Size of the source, which goes with the memory and about with the time it takes. */
  weight: number;
}
type Outcome = PairOutcome | { error: string };

export interface Options {
  /** Directories with the sources, as .y4m files. */
  sources: string[];
  /** Where outcomes are kept, so that nothing is measured twice. */
  cache: string;
  /** Pairs measured at a time. */
  jobs: number;
}

export class Directories {
  private readonly dirs: string[];
  private readonly outcomes = new Map<string, Outcome>();
  private readonly queue: Job[] = [];
  private readonly running = new Map<string, Job>();
  private readonly idle: Worker[] = [];
  private readonly heads = new Map<string, Record<string, string> | undefined>();
  private readonly sizes = new Map<string, number>();
  private latest: Results | null = null;

  constructor(a: string, b: string, private readonly options: Options) {
    this.dirs = [a, b].map((d) => resolve(d));
  }

  /** What there is so far. Looks at the directories again each time, and sees to it that what is new gets measured. */
  async results(): Promise<Results> {
    const skipped: Results["skipped"] = [], sources = await this.findSources(), found = await this.find(sources, skipped);
    const modes = [...Map.groupBy(found, (f) => f.rate.mode)].sort((x, y) => y[1].length - x[1].length), mode = modes[0]?.[0] ?? "crf";
    const { pairs, alone } = pairUp(...[0, 1].map((side) => found.filter((f) => f.side === side && f.rate.mode === mode)) as [Found[], Found[]]);
    const label = (f: Found) => `${basename(this.dirs[f.side])}/${f.file}`;
    for (const f of found) if (f.rate.mode !== mode) skipped.push({ name: label(f), reason: `is encoded with --${f.rate.mode}, most others with --${mode}` });
    for (const f of alone) skipped.push({ name: label(f), reason: `has no counterpart at ${rateLabel(f.rate, f.rate.value)} in the other directory, or more than one` });

    const clips = new Map<string, Clip>(), about: PairOutcome["about"][] = [], wanted: Job[] = [];
    for (const p of pairs) {
      const source = sources.get(p.a.clip)!, st = await Deno.stat(source);
      const key = createHash("sha256").update(JSON.stringify([MEASURE_VERSION, p.a.path, p.a.id, p.b.path, p.b.id, source, st.size, st.mtime?.getTime()])).digest("hex");
      const o = await this.outcome(key);
      if (!o) wanted.push({ key, task: { streams: [p.a.path, p.b.path], source }, weight: this.weigh(source) });
      else if ("error" in o) skipped.push({ name: `${label(p.a)} and ${label(p.b)}`, reason: o.error });
      else {
        const at = (e: Point["a"], f: Found) => ({ ...e, stream: `${"ab"[f.side]}/${f.file}` });
        const clip = clips.get(p.name) ?? { name: p.name, ...o.clip, points: [] };
        if (clip.frames !== o.clip.frames) {
          skipped.push({ name: `${label(p.a)} and ${label(p.b)}`, reason: `have ${o.clip.frames} frames, but ${clip.frames} at another rate` });
          continue;
        }
        clips.set(p.name, clip);
        clip.points.push({ rate: p.a.rate.value, a: at(o.a, p.a), b: at(o.b, p.b), diff: o.diff });
        about.push(o.about);
      }
    }
    this.ask(wanted);
    for (const c of clips.values()) c.points.sort((x, y) => x.rate - y.rate);
    return this.latest = {
      version: RESULTS_VERSION, made: new Date().toISOString(), mode, skipped, pending: wanted.length,
      configs: this.dirs.map((dir, i) => {
        const versions = new Set(about.map((x) => x[i].version));
        return { dir, x264: "", options: "", version: versions.size === 1 ? [...versions][0] : "", settings: common(about.map((x) => x[i].settings)) };
      }),
      rates: [...new Set(pairs.map((p) => p.a.rate.value))].sort((x, y) => x - y),
      clips: [...clips.values()].sort((x, y) => x.name < y.name ? -1 : 1),
    };
  }

  /** Where a stream is that the results name, or null. */
  async stream(name: string): Promise<string | null> {
    const { clips } = this.latest ?? await this.results(), known = clips.some((c) => c.points.some((p) => p.a.stream === name || p.b!.stream === name));
    return known ? join(this.dirs["ab".indexOf(name[0])], name.slice(2)) : null;
  }
  async source(clip: string): Promise<Clip["source"]> {
    return (this.latest ?? await this.results()).clips.find((c) => c.name === clip)?.source ?? null;
  }

  private async findSources(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const d of this.options.sources) {
      for await (const e of Deno.readDir(d)) {
        const name = e.name.replace(/\.y4m$/, "");
        if (name !== e.name && !out.has(name)) out.set(name, resolve(d, e.name));
      }
    }
    return out;
  }

  private async find(sources: Map<string, string>, skipped: Results["skipped"]): Promise<Found[]> {
    const out: Found[] = [];
    for (const side of [0, 1] as const) {
      const files = [...Deno.readDirSync(this.dirs[side])].filter((e) => !e.isDirectory).map((e) => e.name).sort();
      for (const file of files) {
        const leave = (reason: string) => skipped.push({ name: `${basename(this.dirs[side])}/${file}`, reason });
        if (/\.(mkv|mp4)$/i.test(file)) leave("is a container; get the stream out with ffmpeg -c copy -bsf:v h264_mp4toannexb");
        if (!EXTENSION.test(file)) continue;
        const path = join(this.dirs[side], file), st = await Deno.stat(path), id = `${st.size} ${st.mtime?.getTime()}`;
        const name = readName(file, sources.keys()), rate = readRate(file, this.settings(path, id));
        if (!name) leave(`is not named after a clip in ${this.options.sources.join(" or ")}`);
        else if (!rate) leave("says nowhere at which rate it was encoded");
        else out.push({ side, file, path, id, rate, ...name });
      }
    }
    return out;
  }

  /** The settings x264 writes before the first frame. */
  private settings(path: string, id: string): Record<string, string> | undefined {
    const key = `${path} ${id}`;
    if (!this.heads.has(key)) {
      using f = Deno.openSync(path);
      const b = new Uint8Array(1 << 14), d = b.subarray(0, f.readSync(b) ?? 0);
      const sei = splitAnnexB(d).filter((n) => n.type === 6).map((n) => parseSeiX264(unescape(d, n))).find((x) => x);
      this.heads.set(key, sei?.options);
    }
    return this.heads.get(key);
  }

  private file(key: string) {
    return join(this.options.cache, `${key}.json`);
  }

  private async outcome(key: string): Promise<Outcome | null> {
    if (!this.outcomes.has(key)) {
      const kept: Outcome | null = await Deno.readTextFile(this.file(key)).then(JSON.parse).catch(() => null);
      if (kept) this.outcomes.set(key, kept);
    }
    return this.outcomes.get(key) ?? null;
  }

  /** Measure these, and nothing asked for before that is no longer wanted. Small pictures first, so that there is soon something to see. */
  private ask(jobs: Job[]) {
    this.queue.length = 0;
    this.queue.push(...jobs.filter((j) => !this.running.has(j.key) && !this.outcomes.has(j.key)).sort((x, y) => x.weight - y.weight));
    this.next();
  }

  private next() {
    if (!this.queue.length) for (const w of this.idle.splice(0)) w.terminate();
    // As many pixels at a time as so many 1080p pictures have.
    const room = this.options.jobs * 1920 * 1080, used = () => [...this.running.values()].reduce((s, j) => s + j.weight, 0);
    while (this.queue.length && this.running.size < this.options.jobs && (!this.running.size || used() + this.queue[0].weight <= room)) this.start(this.queue.shift()!);
  }

  private start(job: Job) {
    const w = this.idle.pop() ?? new Worker(new URL("./dirs_worker.ts", import.meta.url), { type: "module" });
    this.running.set(job.key, job);
    const over = async (o: Outcome) => {
      this.outcomes.set(job.key, o);
      this.running.delete(job.key);
      this.next();
      // What went wrong may be mended by the next start.
      if ("error" in o) return;
      const to = this.file(job.key);
      try {
        await Deno.mkdir(this.options.cache, { recursive: true });
        await Deno.writeTextFile(`${to}.new`, JSON.stringify(o));
        await Deno.rename(`${to}.new`, to);
      } catch (e) {
        console.error(`cannot keep results in ${this.options.cache}: ${(e as Error).message}`);
      }
    };
    w.onmessage = (e: MessageEvent<Outcome>) => {
      this.idle.push(w);
      over(e.data);
    };
    // Out of memory, say. The others can still be done.
    w.onerror = (e) => {
      e.preventDefault();
      w.terminate();
      over({ error: e.message || "the worker crashed" });
    };
    w.postMessage(job.task);
  }

  /** Luma samples in a picture of a .y4m file. */
  private weigh(source: string): number {
    if (!this.sizes.has(source)) {
      using f = Deno.openSync(source);
      const b = new Uint8Array(256), head = new TextDecoder().decode(b.subarray(0, f.readSync(b) ?? 0));
      this.sizes.set(source, Number(/ W(\d+)/.exec(head)?.[1] ?? 0) * Number(/ H(\d+)/.exec(head)?.[1] ?? 0));
    }
    return this.sizes.get(source)!;
  }
}

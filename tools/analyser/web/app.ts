// The page: loads files, keeps track of what is shown, and connects the parts.
import { anchorOf, Clip, isCut, Results, RESULTS_VERSION } from "../src/clips.ts";
import { DIFF_KINDS, DIFF_LABELS, incomparable } from "../src/diff.ts";
import type { Samples } from "../src/pic.ts";
import { Planes } from "../src/recon.ts";
import { FrameSummary, GROUPS } from "../src/summary.ts";
import { Client, Closed } from "./client.ts";
import { clipsPage, ClipsView, firstView, rateSwitch } from "./clips.ts";
import type { Layout } from "../src/y4m.ts";
import { Player, Playing } from "./player.ts";
import { compareSignatures, FrameView, MbView, PixelView, Remote, ScanItem, StreamIndex, SourceIndex } from "./engine.ts";
import { esc, GROUP_LABELS, int, num, pct, short, signed, TYPE_NAMES } from "./format.ts";
import { probe } from "./graph.ts";
import { Layer, PIC_LAYERS, TRACE_LAYERS } from "./layers.ts";
import { differenceToRgba, DIVERGING, draw, gradient, planesToRgba, scaleOf, SEQUENTIAL, TINTS, View } from "./paint.ts";
import { blockPanel, framePanel, OpenState, PanelSide, streamPanel, Thumb } from "./panels.ts";
import { columnAt, drawTimeline, GUTTER, heightOf, Theme, Timeline, Track } from "./timeline.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const select = (id: string) => $<HTMLSelectElement>(id);

interface Side extends PanelSide {
  client: Client;
  sigs: (Uint32Array | null)[];
  errors: (string | null)[];
  /** Pixels that arrived before the frame they belong to was put on show. */
  early: PixelView | null;
  detail: MbView | null;
  from?: string;
  /** Pictures vectors point at, most recently used last; null while on the way. */
  refs: Map<number, Planes | null>;
  /** Rendered base pictures of the current frame. */
  bases: Map<string, HTMLCanvasElement>;
}

const REFS_KEPT = 12;
/** How long to hold the previous frame rather than show the next without its picture. */
const PATIENCE_MS = 150;

const state = {
  sides: [] as Side[],
  source: null as Named & { index: SourceIndex } | null,
  /** Counts up whenever files come or go, to recognise answers that are out of date. */
  generation: 0,
  /** Display position asked for, and the one on show. */
  frame: 0,
  shown: -1,
  /** The stream on show. */
  view: 0,
  /** Whether the source is on show in its place. */
  original: false,
  /** Plays the streams that are open, once asked to. */
  player: null as Player | null,
  pin: -1,
  hover: -1,
  /** Block the inspector stays on when nothing is hovered or pinned. */
  last: -1,
  diffs: [] as ({ counts: number[]; first: number } | null)[],
  kinds: null as Uint8Array | null,
  share: false,
  coded: false,
  col: 0,
  tlHover: -1,
  tab: "block",
  open: new Map() as OpenState,
  everyElement: false,
  coefBlock: 0,
  zoomed: false,
};
const cam: View = { w: 0, h: 0, dpr: 1, zoom: 1, x: 0, y: 0 };

const comparing = () => state.sides.length > 1;
const frames = () => Math.max(0, ...state.sides.map((s) => s.index.pics.length));
/** The stream whose picture and vectors are on show. */
const playing = () => !!state.player?.playing;
const front = () => state.sides[state.view] ?? state.sides[0];
const target = () => state.hover >= 0 ? state.hover : state.pin >= 0 ? state.pin : state.last;
const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);

/** The clips of a comparison, when the page was opened on one. */
interface Library {
  results: Results;
  /** What the paths in the results and the names of the clips are appended to. */
  files: string;
  sources: string;
  /** Where the server compares streams with their source, empty if it does not. */
  quality: string;
  /** Where it has sources as videos, likewise. */
  playable: string;
  view: ClipsView;
  /** The clip whose streams are open, or null for the overview. */
  at: { clip: Clip; rate: number } | null;
  /** How far the overview and the page were scrolled when it was left. */
  scroll: [number, number];
}
let library: Library | null = null;
/** Aborted on the way to another clip, so that what was still being fetched and opened for this one is dropped. */
let trip = new AbortController();

function say(text: string, bad = false) {
  const m = $("message");
  m.textContent = text;
  m.hidden = !text;
  m.classList.toggle("bad", bad);
}
const complain = (e: unknown, about = "") => e instanceof Closed || say(about + messageOf(e), true);

// ---------- redrawing ----------

const dirty = { timeline: false, picture: false, panel: false };
let queued = false;
function redraw(...what: (keyof typeof dirty)[]) {
  for (const k of what) dirty[k] = true;
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    if (dirty.timeline) dirty.timeline = false, renderTimeline();
    if (dirty.picture) dirty.picture = false, renderPicture();
    if (dirty.panel) dirty.panel = false, renderPanel();
    if (needsSource()) compare();
  });
}

let theme: Theme;
function readTheme() {
  const css = getComputedStyle(document.documentElement), v = (n: string) => css.getPropertyValue(n).trim();
  theme = {
    groups: GROUPS.map((_, i) => v(`--g${i}`)), ink: v("--ink"), ink2: v("--ink-2"), muted: v("--muted"), grid: v("--grid"), axis: v("--axis"),
    surface: v("--surface"), sel: v("--sel"), wash: v("--wash"),
  };
  redraw("timeline");
}

// ---------- files ----------

interface Named<D = Blob | Remote> {
  name: string;
  data: D;
  /** What the server calls it, for a stream that has its quality measured there. */
  from?: string;
}
const isLocal = (f: Named): f is Named<Blob> => f.data instanceof Blob;

async function kindOf(b: Blob): Promise<"stream" | "trace" | "source" | "container" | null> {
  const d = new Uint8Array(await b.slice(0, 64).arrayBuffer()), s = String.fromCharCode(...d);
  if (s.startsWith("X264TRC")) return "trace";
  if (s.startsWith("YUV4MPEG2")) return "source";
  if (s.slice(4, 8) === "ftyp" || s.startsWith("\x1aE\xdf\xa3") || s.startsWith("FLV")) return "container";
  return /^\0{2,}\x01/.test(s) ? "stream" : null;
}

async function load(files: Named[]) {
  say("");
  const problems = await take(files);
  if (problems.length) say(problems.join(" "), true);
}

/** Open files, and return what went wrong. */
async function take(files: Named[]): Promise<string[]> {
  const { signal } = trip;
  // Only sources are left on the server.
  const kinds = await Promise.all(files.map((f) => isLocal(f) ? kindOf(f.data) : "source")), problems: string[] = [];
  const each = async <D>(kind: string, f: (x: Named<D>) => Promise<void>) => {
    for (const [i, x] of files.entries()) {
      if (kinds[i] !== kind || signal.aborted) continue;
      try {
        await f(x as Named<D>);
      } catch (e) {
        if (!(e instanceof Closed)) problems.push(`${x.name}: ${messageOf(e)}.`);
      }
    }
  };
  // Traces and sources need their stream.
  await each("stream", addStream);
  await each("trace", addTrace);
  await each("source", addSource);
  files.forEach((f, i) => {
    if (kinds[i] === "container") problems.push(`${f.name} is a container. Extract the stream with: ffmpeg -i ${f.name} -c copy -bsf:v h264_mp4toannexb out.264`);
    else if (!kinds[i]) problems.push(`${f.name} is not a raw H.264 stream, an x264 trace or a .y4m source.`);
  });
  return problems;
}

async function addStream({ name, data, from }: Named<Blob>) {
  const client = new Client(), { signal } = trip;
  let index: StreamIndex;
  try {
    index = await client.call("open", data);
    if (signal.aborted) throw new Closed();
    const a = state.sides[0]?.index, sps = (i: StreamIndex) => ({ sps: i }) as unknown as Parameters<typeof incomparable>[0];
    const why = a && incomparable(sps(a), sps(index));
    if (why) throw new Error(`cannot be compared with ${state.sides[0].name}, ${why}`);
  } catch (e) {
    client.close();
    throw e;
  }
  const n = index.pics.length, none = () => new Array(n).fill(null);
  const s: Side = {
    tag: "", name, from, index, client, summaries: none(), sigs: none(), errors: none(), traceName: null, trace: null,
    psnrY: new Float32Array(n).fill(NaN), psnrC: new Float32Array(n).fill(NaN), view: null, pixels: null, early: null, detail: null,
    refs: new Map(), bases: new Map(),
  };
  client.on.scan = (items) => scanned(s, items);
  client.on.scanned = () => redraw("timeline", "panel");
  client.on.quality = (l) => {
    for (const q of l) s.psnrY[q.id] = q.luma, s.psnrC[q.id] = q.chroma;
    redraw("timeline");
    if (state.tab !== "block") redraw("panel");
  };
  client.on.progress = (p) => {
    if (s === front() && p.id === s.view?.id && !s.pixels) $("note").textContent = `Decoding, ${p.done} of ${p.total} frames…`;
  };
  if (comparing()) state.sides.pop()!.client.close();
  state.sides.push(s);
  if (state.source) attach(s, state.source.data).catch((e) => complain(e, `${state.source?.name}: `));
  arrange();
}

async function addTrace({ name, data }: Named<Blob>) {
  if (!state.sides.length) throw new Error("open the stream it belongs to first");
  let problem: unknown;
  // A stream still without a trace is the likelier owner.
  for (const s of [...state.sides].sort((a, b) => +!!a.trace - +!!b.trace)) {
    try {
      s.trace = await s.client.call("trace", data);
      s.traceName = name;
      return reload();
    } catch (e) {
      problem = e;
    }
  }
  throw problem;
}

/** Have a stream measured against a source, forgetting what came of another. */
function attach(s: Side, data: Named["data"]) {
  s.psnrY.fill(NaN), s.psnrC.fill(NaN);
  if (data instanceof Blob) return s.client.call("source", data);
  return s.client.call("source", { ...data, quality: data.quality && s.from ? data.quality + encodeURIComponent(s.from) : undefined });
}

async function addSource({ name, data }: Named) {
  if (!state.sides.length) throw new Error("open a stream first");
  const [index] = await Promise.all(state.sides.map((s) => attach(s, data)));
  if (state.original) stopPlaying();
  state.player?.remove(TRACK[2]);
  state.source = { name, data, index };
  reload();
}

function remove(what: string) {
  const [s] = state.sides.splice("AB".indexOf(what), 1);
  s?.client.close();
  arrange();
  // With the last stream of a clip gone there is nothing left to see of it.
  if (library && !state.sides.length) toOverview();
}

/** Start over with the current set of streams. */
function arrange() {
  state.player?.close();
  state.player = null;
  state.sides.forEach((s, i) => s.tag = comparing() ? "AB"[i] : "");
  state.diffs = new Array(frames()).fill(null);
  state.kinds = null;
  if (!comparing()) state.view = 0;
  state.frame = Math.min(state.frame, Math.max(0, frames() - 1));
  if (!state.sides.length) state.source = null, state.original = false, state.pin = state.last = -1;
  for (const s of state.sides) {
    s.sigs.fill(null);
    s.client.call("scan", comparing()).catch(complain);
  }
  state.col = 0;
  if (!state.zoomed) fit();
  reload();
}

/** Fetch the frame again, as there is more to know about it. */
function reload() {
  state.generation++;
  state.shown = -1;
  renderControls();
  redraw("timeline", "picture", "panel");
  show();
}

function scanned(s: Side, items: ScanItem[]) {
  for (const it of items) {
    s.summaries[it.id] = it.summary, s.errors[it.id] = it.error;
    if (!it.sig || !comparing()) continue;
    s.sigs[it.id] = it.sig;
    const f = s.index.pics[it.id].display, [a, b] = state.sides, ia = a.index.order[f], ib = b.index.order[f];
    const x = a.sigs[ia], y = b.sigs[ib];
    if (!x || !y) continue;
    const d = compareSignatures(x, y);
    state.diffs[f] = { counts: d.counts, first: d.kinds.findIndex((k) => k > 0) };
    a.sigs[ia] = b.sigs[ib] = null;
  }
  redraw("timeline");
  if (state.tab === "stream") redraw("panel");
}

// ---------- frames ----------

function go(f: number) {
  if (!frames()) return;
  state.frame = Math.max(0, Math.min(frames() - 1, f));
  if (playing()) return void state.player!.play(state.frame);
  follow();
  renderNav();
  redraw("timeline");
  show();
}

/** Display position `d` frames on, in the order of the timeline. */
function step(d: number) {
  const c = columns(), i = c.indexOf(state.frame);
  go(c[Math.max(0, Math.min(c.length - 1, i + d))]);
}

let busy = false;
/** Bring the frame asked for on show. One at a time: whatever was asked for meanwhile comes next. */
async function show() {
  if (busy) return;
  busy = true;
  try {
    while (state.sides.length && state.shown !== state.frame && !playing()) {
      const f = state.frame, gen = state.generation, sides = [...state.sides];
      const ids = sides.map((s) => s.index.order[f]);
      let views: (FrameView | null)[];
      try {
        views = await Promise.all(sides.map((s, i) => ids[i] === undefined ? null : s.client.call("frame", ids[i], sides.length > 1)));
      } catch (e) {
        if (gen !== state.generation) continue;
        say(messageOf(e), true);
        break;
      }
      if (gen !== state.generation) continue;
      let problem = "";
      const pixels = sides.map((s, i) => ids[i] === undefined ? null : s.client.call("pixels", ids[i]).then((p) => {
        if (p) picture(s, p);
      }, (e) => {
        if (gen === state.generation && state.frame === f) $("note").textContent = problem = messageOf(e);
      }));
      await Promise.race([Promise.all(pixels), new Promise((r) => setTimeout(r, PATIENCE_MS))]);
      if (gen !== state.generation) continue;
      state.shown = f;
      sides.forEach((s, i) => {
        const v = s.view = views[i];
        s.pixels = v && [s.early, s.pixels].find((p) => p?.id === v.id) || null;
        s.early = null, s.detail = null;
        s.bases.clear();
      });
      const [a, b] = views;
      state.kinds = a?.sig && b?.sig ? compareSignatures(a.sig, b.sig).kinds : null;
      $("note").textContent = problem;
      renderControls();
      redraw("picture", "panel");
      detail();
    }
  } finally {
    busy = false;
  }
}

// ---------- playing ----------

const TRACK = ["A", "B", "source"];
/** The track that goes with what is on show. */
const onShow = () => state.original ? TRACK[2] : TRACK[Math.min(state.view, state.sides.length - 1)];

const FASTEST = 300;
/** Frames per second to play at. Streams made from other containers may have the clock of those in its place. */
function frameRate(): [number, number] {
  const [n, d] = state.sides[0].index.fps ?? [0, 1], source = state.source?.index.fps;
  return n > 0 && n / d <= FASTEST ? [n, d] : source ? [Math.round(source * 1000), 1000] : [25, 1];
}
let fps: [number, number] = [25, 1];

async function play() {
  if (playing()) return stopPlaying();
  if (!state.sides.length) return;
  try {
    if (!("requestVideoFrameCallback" in HTMLVideoElement.prototype)) throw new Error("this browser is too old to play streams here");
    if (!state.player) fps = frameRate();
    const p = state.player ??= new Player(fps[0] / fps[1], frames(), played, (why) => {
      complain(new Error(why));
      stopPlaying();
    }, (from, to) => state.frame === from && go(to));
    p.speed = +select("speed").value;
    await Promise.all(state.sides.map((s, i) => p.add(TRACK[i], async () => new Blob([await s.client.call("playable", fps) as BlobPart], { type: "video/mp4" }))));
    if (state.original) await addSourceTrack(p);
    // Something else was opened, or it was asked for twice.
    if (p !== state.player || playing()) return;
    p.show(onShow());
    p.play(state.frame);
    renderControls();
  } catch (e) {
    complain(e);
  }
}

/** Have the server make something of the source that can be played, as it is far too large as it is. */
async function addSourceTrack(p: Player) {
  const data = state.source?.data;
  if (p.has("source") || !data) return;
  if (data instanceof Blob || !data.playable) throw new Error("only a source on a server can be played");
  $("note").textContent = "Preparing the source for playing…";
  try {
    await p.add("source", async () => {
      const r = await fetch(`${data.playable}?frames=${frames()}`);
      if (!r.ok) throw new Error(`the server cannot make a video of the source: ${await r.text()}`);
      return r.blob();
    });
  } finally {
    $("note").textContent = "";
  }
}

let drawn = 0;
const TIMELINE_MS = 120;
function played(p: Playing) {
  state.frame = p.frame;
  renderPlayed(p);
  // The timeline has a bar for every frame, which takes too long to do each time.
  if (performance.now() - drawn < TIMELINE_MS) return;
  drawn = performance.now();
  follow();
  renderNav();
  redraw("timeline");
}

/** Draw what is being played, without anything on top, as there is no time to look at every block. */
function renderPlayed({ video, key }: Playing) {
  const s = state.sides[0], cv = $<HTMLCanvasElement>("cv"), g = cv.getContext("2d")!, z = cam.zoom * cam.dpr, [l, , t] = s.index.crop.map((c) => c * 2);
  size(cv, cam.w, cam.h, cam.dpr);
  g.clearRect(0, 0, cv.width, cv.height);
  g.imageSmoothingEnabled = cam.zoom < 2;
  g.drawImage(video, (l - cam.x) * z, (t - cam.y) * z, s.index.width * z, s.index.height * z);
  $("scale").textContent = key === "source" ? "The source, lightly compressed for playing." : "";
}

/** Stop playing, and show all there is to know about the frame it stopped at. */
function stopPlaying() {
  if (!playing()) return;
  go(state.player!.pause());
  renderControls();
}

function picture(s: Side, p: PixelView) {
  if (s.view?.id !== p.id || state.shown !== state.frame) {
    s.early = p;
    if (s.view?.id !== p.id) return;
  }
  s.pixels = p;
  s.bases.clear();
  $("note").textContent = "";
  redraw("picture", "panel");
}

/** Whether something on show is about the source, which may have to come over a network. */
const needsSource = () => !!state.source && (state.original || ["source", "error"].includes(select("base").value) || select("layer").value === MSE.key || (state.tab === "block" && target() >= 0));

/** Samples of the source frame last needed, as all streams compare with the same. */
let held: { url: string; frame: number; bytes: Promise<Uint8Array>; stop: AbortController } | null = null;
function sourceBytes({ url }: Remote, { start, length, stride }: Layout, frame: number): Promise<Uint8Array> {
  if (held?.url === url && held.frame === frame) return held.bytes;
  held?.stop.abort();
  const stop = new AbortController(), from = start + frame * stride;
  const read = async () => {
    const r = await fetch(url, { headers: { range: `bytes=${from}-${from + length - 1}` }, signal: stop.signal }), b = new Uint8Array(await r.arrayBuffer());
    if (r.status !== 206 || b.length !== length) throw new Error("the server no longer sends the source");
    return b;
  };
  held = { url, frame, bytes: read(), stop };
  return held.bytes;
}

const compared = new WeakSet<PixelView>();
/** Add the source to the pictures on show that do without so far. */
async function compare() {
  const { data, index } = state.source!, f = state.shown, todo = state.sides.filter((s) => s.pixels && !s.pixels.source && !compared.has(s.pixels));
  if (!todo.length || f < 0 || f >= index.count) return;
  for (const s of todo) compared.add(s.pixels!);
  try {
    const bytes = data instanceof Blob ? undefined : await sourceBytes(data, index.layout, f);
    await Promise.all(todo.map(async (s) => {
      const p = s.pixels, x = p && await s.client.call("against", p.id, bytes);
      if (!x || s.pixels !== p) return;
      // Another object, as what is drawn is kept for as long as the picture is the same.
      s.pixels = { ...p, ...x };
      s.bases.clear();
      redraw("picture", "panel");
    }));
  } catch (e) {
    if (state.shown === f) complain(e);
  }
}

let asking = false;
/** Get everything about the block under the pointer. One at a time, as above. */
async function detail() {
  if (asking) return;
  asking = true;
  try {
    for (;;) {
      const mb = target(), want = state.sides.filter((s) => s.view && mb >= 0 && (s.detail?.id !== s.view.id || s.detail.mb !== mb));
      if (!want.length) break;
      await Promise.all(want.map(async (s) => {
        const id = s.view!.id, d = await s.client.call("mb", id, mb);
        if (s.view?.id === id) s.detail = d;
      }));
      if (state.tab === "block") redraw("panel");
    }
  } catch (e) {
    complain(e);
  } finally {
    asking = false;
  }
}

function point(mb: number) {
  if (mb === state.hover) return;
  state.hover = mb;
  if (mb >= 0) state.last = mb;
  redraw("picture");
  detail();
  if (mb < 0) redraw("panel");
}

function pin(mb: number) {
  // The pointer may be resting elsewhere; it takes over again when it moves.
  state.pin = mb, state.hover = -1;
  if (mb >= 0) state.last = mb, state.coefBlock = 0;
  redraw("picture", "panel");
  detail();
}

/** Pin the next block that was decided differently, going through the frames in coding order. */
function nextDifference(dir: 1 | -1) {
  if (!comparing() || !state.kinds) return;
  const real = (k: number) => k > 0 && DIFF_KINDS[k] !== "inherited";
  const scan = (kinds: Uint8Array, from: number) => {
    for (let mb = from; mb >= 0 && mb < kinds.length; mb += dir) if (real(kinds[mb])) return mb;
    return -1;
  };
  const here = scan(state.kinds, state.pin < 0 ? dir > 0 ? 0 : state.kinds.length - 1 : state.pin + dir);
  if (here >= 0) return pin(here);
  const { pics, order } = state.sides[0].index;
  for (let id = order[state.frame] + dir; id >= 0 && id < pics.length; id += dir) {
    const d = state.diffs[pics[id].display];
    if (!d?.counts.some((n, k) => n && real(k))) continue;
    go(pics[id].display);
    const wait = () => {
      if (state.frame !== pics[id].display) return;
      if (state.shown !== state.frame || !state.kinds) return void setTimeout(wait, 20);
      pin(scan(state.kinds, dir > 0 ? 0 : state.kinds.length - 1));
    };
    return wait();
  }
  $("note").textContent = dir > 0 ? "No further differences." : "No earlier differences.";
}

// ---------- timeline ----------

function columns(): number[] {
  const n = frames(), all = Array.from({ length: n }, (_, i) => i);
  if (!state.coded || !n) return all;
  // B may be longer; what A lacks comes last.
  const a = state.sides[0].index.pics.map((p) => p.display);
  return [...a, ...all.slice(a.length)];
}

type TrackSpec = Omit<Track, "values"> & { of: (s: Side, id: number, f: number) => number; when: () => boolean };
const some = (f: (s: Side) => unknown) => () => state.sides.some(f);
const TRACKS: TrackSpec[] = [
  { key: "qp", label: "Mean QP", unit: "", digits: 1, floating: true, when: () => true, of: (s, id) => s.summaries[id]?.qp ?? NaN },
  {
    key: "skip", label: "Skipped blocks", unit: "%", digits: 0, when: () => true,
    of: (s, id) => s.summaries[id] ? s.summaries[id]!.skip / (s.index.mbW * s.index.mbH) * 100 : NaN,
  },
  {
    key: "diff", label: "Blocks that differ", unit: "%", digits: 0, when: comparing,
    of: (s, _, f) => s === state.sides[0] && state.diffs[f] ? (1 - state.diffs[f]!.counts[0] / (s.index.mbW * s.index.mbH)) * 100 : NaN,
  },
  { key: "psnr", label: "Luma PSNR", unit: "dB", digits: 1, floating: true, when: () => !!state.source, of: (s, id) => s.psnrY[id] },
  { key: "cost", label: "Lookahead cost", unit: "SATD", digits: 0, when: some((s) => s.trace), of: (s, id) => s.trace?.frames[id].cost ?? NaN },
  { key: "vbv", label: "VBV fill", unit: "%", digits: 0, when: some((s) => s.trace?.frames.some((f) => f.fill !== null)), of: (s, id) => s.trace?.frames[id].fill ?? NaN },
];

function track(): Track | null {
  const t = TRACKS.find((x) => x.key === select("track").value && x.when());
  return t ? { ...t, values: state.sides.map((s) => Float32Array.from({ length: frames() }, (_, f) => s.index.order[f] === undefined ? NaN : t.of(s, s.index.order[f], f))) } : null;
}

const fitted = () => Math.min(22, (($("tl").clientWidth || 800) - GUTTER) / Math.max(1, frames()));
const colWidth = () => state.col || Math.max(4, fitted());

function timeline(): Timeline {
  const box = $("tl"), sides = state.sides.map((s) => Array.from({ length: frames() }, (_, f) => s.summaries[s.index.order[f]] ?? null));
  let peak = 0;
  for (const s of state.sides) for (const x of s.summaries) if (x) peak = Math.max(peak, x.bytes * 8);
  return {
    w: box.clientWidth || 800, h: heightOf(comparing(), !!track()), dpr: window.devicePixelRatio || 1, scroll: box.scrollLeft, col: colWidth(), columns: columns(),
    sides, share: state.share, track: track(), current: state.frame, hover: state.tlHover, peak,
  };
}

function renderTimeline() {
  if (!state.sides.length) return;
  const t = timeline(), cv = $<HTMLCanvasElement>("tl-cv");
  $("tl-space").style.width = `${Math.floor(GUTTER + t.col * t.columns.length)}px`;
  size(cv, t.w, t.h, t.dpr);
  drawTimeline(cv.getContext("2d")!, t, theme);
  renderTip(t);
}

function size(cv: HTMLCanvasElement, w: number, h: number, dpr: number) {
  const W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (cv.width !== W || cv.height !== H) cv.width = W, cv.height = H;
  cv.style.width = `${w}px`, cv.style.height = `${h}px`;
}

function renderTip(t: Timeline) {
  const tip = $("tip"), f = state.tlHover, s = f >= 0 ? t.sides.map((x) => x[f]) : [], any = s.find((x) => x);
  tip.hidden = !any;
  if (!any) return;
  const types = s.map((x) => x ? TYPE_NAMES[x.type] : "missing"), rows = GROUPS.map((g, i) =>
    `<tr><td><i class="sw g${i}"></i> ${GROUP_LABELS[g]}</td>${s.map((x) => `<td class="n">${x ? t.share ? pct(x.bits[g], x.bytes * 8) : int(x.bits[g]) : "–"}</td>`).join("")}</tr>`);
  const line = (name: string, f: (x: FrameSummary | null, i: number) => string) => `<tr class="tot"><td>${name}</td>${s.map((x, i) => `<td class="n">${f(x, i)}</td>`).join("")}</tr>`;
  tip.innerHTML = `<h4>Frame ${f} · ${types[0] === types[1] || types.length < 2 ? types[0] : types.join(" / ")}</h4><table>${rows.join("")}` +
    line("Bits", (x) => x ? int(x.bytes * 8) : "–") + (t.track ? line(`${t.track.label}${t.track.unit ? `, ${t.track.unit}` : ""}`, (_, i) => num(t.track!.values[i][f], t.track!.digits)) : "") + "</table>";
  const x = GUTTER + (t.columns.indexOf(f) + 0.5) * t.col - t.scroll;
  tip.style.left = x < t.w / 2 ? `${x + 16}px` : "auto";
  tip.style.right = x < t.w / 2 ? "auto" : `${t.w - x + 16}px`;
}

/** Scroll the timeline to keep the current frame in sight. */
function follow() {
  const box = $("tl"), c = colWidth(), x = columns().indexOf(state.frame) * c, room = box.clientWidth - GUTTER;
  if (x < box.scrollLeft) box.scrollLeft = x - room / 3;
  else if (x + c > box.scrollLeft + room) box.scrollLeft = x + c - room * 2 / 3;
}

function zoomTimeline(f: number) {
  const box = $("tl"), was = colWidth(), low = Math.min(4, fitted());
  state.col = f ? Math.max(low, Math.min(40, was * f)) : fitted();
  const x = columns().indexOf(state.frame) + 0.5;
  const at = GUTTER + x * was - box.scrollLeft;
  $("tl-space").style.width = `${Math.floor(GUTTER + state.col * frames())}px`;
  box.scrollLeft = GUTTER + x * state.col - at;
  redraw("timeline");
}

// ---------- picture ----------

interface Base {
  key: string;
  label: string;
  when: () => boolean;
  /** Fill in the samples, or return false if they are not there. */
  into: (s: Side, out: Uint8ClampedArray) => boolean;
}
const minus = (a: Planes | null | undefined, b: Planes | null | undefined, gain: number, out: Uint8ClampedArray) => !!a && !!b && (differenceToRgba(a, b, gain, out), true);
const plain = (p: Planes | null | undefined, out: Uint8ClampedArray) => !!p && (planesToRgba(p, out), true);
const always = () => true;
const BASES: Base[] = [
  { key: "out", label: "Decoded picture", when: always, into: (s, o) => plain(s.pixels?.out, o) },
  { key: "pred", label: "Prediction", when: always, into: (s, o) => plain(s.pixels?.pred, o) },
  { key: "residual", label: "Residual ×4", when: always, into: (s, o) => minus(s.pixels?.pre, s.pixels?.pred, 4, o) },
  { key: "pre", label: "Before deblocking", when: always, into: (s, o) => plain(s.pixels?.pre, o) },
  { key: "deblock", label: "Deblocking change ×8", when: always, into: (s, o) => minus(s.pixels?.out, s.pixels?.pre, 8, o) },
  { key: "source", label: "Source", when: () => !!state.source, into: (s, o) => plain(s.pixels?.source, o) },
  { key: "error", label: "Error against source ×4", when: () => !!state.source, into: (s, o) => minus(s.pixels?.out, s.pixels?.source, 4, o) },
  { key: "ab", label: "B minus A ×8", when: comparing, into: (_, o) => minus(state.sides[1]?.pixels?.out, state.sides[0]?.pixels?.out, 8, o) },
  { key: "none", label: "None", when: always, into: () => false },
];

function base(s: Side, key = select("base").value): HTMLCanvasElement | null {
  const b = BASES.find((x) => x.key === key && x.when()) ?? BASES[0], old = s.bases.get(b.key);
  if (old) return old;
  const w = s.index.mbW * 16, h = s.index.mbH * 16, cv = document.createElement("canvas"), g = cv.getContext("2d")!;
  cv.width = w, cv.height = h;
  const img = g.createImageData(w, h);
  if (!b.into(s, img.data)) return null;
  g.putImageData(img, 0, 0);
  s.bases.set(b.key, cv);
  return cv;
}

const MSE: Layer = { key: "mse", label: "Error against source", group: "Quality", unit: "MSE", digits: 1, about: "Mean squared luma error of the shown picture, after deblocking." };
const APART: Layer = { key: "ab", label: "A and B pictures apart", group: "Quality", unit: "MSE", digits: 1, about: "Mean squared luma difference between the two decoded pictures." };

function layers(): Layer[] {
  const out: Layer[] = [...PIC_LAYERS];
  if (state.source) out.push(MSE);
  if (comparing()) out.push(APART);
  if (state.sides.some((s) => s.trace)) {
    out.push(...TRACE_LAYERS);
    const mine = new Map(state.sides.flatMap((s) => s.view?.trace?.layers ?? []).filter((l) => l.layer.key.startsWith("u.")).map((l) => [l.layer.key, l.layer]));
    out.push(...mine.values());
  }
  return out;
}

/** Values of a layer for one stream's current frame, or null if it has none. */
function valuesOf(s: Side, key: string): Float32Array | null {
  const v = s.view;
  if (!v) return null;
  const own = PIC_LAYERS.find((l) => l.key === key);
  if (own) {
    const x = { pic: v.pic, displayOf: (id: number) => s.index.pics[id].display, display: v.head.display };
    return Float32Array.from({ length: v.pic.n }, (_, mb) => v.pic.cls[mb] > 18 ? NaN : own.of(x, mb));
  }
  if (key === "mse") return s.pixels?.mse ?? null;
  if (key === "ab") {
    const [a, b] = state.sides.map((x) => x.pixels?.out);
    if (!a || !b) return null;
    const sum = new Float32Array(v.pic.n), p = 1 / (1 << (a.depth - 8)), q = 1 / (1 << (b.depth - 8));
    for (let y = 0, i = 0; y < a.h; y++) for (let x = 0; x < a.w; x++, i++) sum[(y >> 4) * v.pic.mbW + (x >> 4)] += (a.y[i] * p - b.y[i] * q) ** 2 / 256;
    return sum;
  }
  return v.trace?.layers.find((l) => l.layer.key === key)?.values ?? null;
}

let heatCache: { tag: string; pics: unknown[]; heat: { layer: Layer; values: Float32Array } | null } | null = null;
function heat() {
  const key = select("layer").value, layer = layers().find((l) => l.key === key);
  if (!layer) return null;
  const pics = state.sides.flatMap((s) => [s.view, s.pixels]), tag = `${key} ${state.view}`;
  if (heatCache?.tag !== tag || heatCache.pics.length !== pics.length || heatCache.pics.some((p, i) => p !== pics[i])) {
    let h: { layer: Layer; values: Float32Array } | null = null;
    const v = valuesOf(front(), key);
    if (v) h = { layer, values: v };
    heatCache = { tag, pics, heat: h };
  }
  return heatCache.heat && { ...heatCache.heat, scale: scaleOf(heatCache.heat.values, heatCache.heat.layer) };
}

const checked = (id: string) => input(id).checked;

function renderPicture() {
  const s = front(), cv = $<HTMLCanvasElement>("cv"), still = state.player?.still;
  // What was played stays until the frame it stopped at is there.
  if (still && (playing() || still.frame === state.frame && still.key === onShow() && (state.shown !== state.frame || !s?.pixels || state.original && !s.pixels.source))) return renderPlayed(still);
  size(cv, cam.w, cam.h, cam.dpr);
  const g = cv.getContext("2d")!;
  if (!s?.view) {
    g.clearRect(0, 0, cv.width, cv.height);
    $("scale").innerHTML = s ? "This stream has no such frame." : "";
    return;
  }
  if (state.original) {
    // As it is: what is drawn on top belongs to the streams.
    draw(g, {
      view: cam, base: base(s, "source"), mbW: s.index.mbW, mbH: s.index.mbH, crop: s.index.crop, pic: s.view.pic, heat: null, tint: false,
      partitions: false, types: false, vectors: false, kinds: null, pin: state.pin, hover: state.hover,
    });
    $("scale").innerHTML = s.pixels?.source ? "" : state.shown < state.source!.index.count ? "Fetching the source…" : "The source has no such frame.";
    return;
  }
  const h = heat(), key = select("layer").value;
  draw(g, {
    view: cam, base: base(s), mbW: s.index.mbW, mbH: s.index.mbH, crop: s.index.crop, pic: s.view.pic, heat: h, tint: key === "tint",
    partitions: checked("ov-part"), types: checked("ov-type"), vectors: checked("ov-mv"), kinds: checked("ov-diff") ? state.kinds : null,
    pin: state.pin, hover: state.hover,
  });
  const parts: string[] = [];
  if (key === "tint") parts.push(TINTS.map((t) => `<span><i class="sw" style="background:${t.color}"></i>${t.label}</span>`).join(""));
  else if (h) {
    const { lo, hi, clipped } = h.scale, mb = target(), v = mb >= 0 ? h.values[mb] : NaN, unit = h.layer.unit ? ` ${h.layer.unit}` : "", d = h.layer.digits;
    const end = (x: number, sign: string) => `${clipped && sign ? sign : ""}${h.layer.signed ? signed(x, d) : short(x, d)}`;
    parts.push(`<span title="${esc(h.layer.about)}">${esc(h.layer.label)}</span><span class="hl">${end(lo, h.layer.signed ? "≤" : "")}<i style="background:${gradient(h.layer.signed ? DIVERGING : SEQUENTIAL)}"></i>${end(hi, "≥")}${unit}</span>`);
    if (!Number.isNaN(v)) parts.push(`<span>This block <b>${h.layer.signed ? signed(v, d) : num(v, d)}</b></span>`);
  } else if (key) {
    parts.push(`<span>${!s.trace && TRACE_LAYERS.some((l) => l.key === key) ? `No trace is open for ${s.tag || "this stream"}.` : "No values for this frame."}</span>`);
  }
  if (state.kinds && checked("ov-diff")) {
    const n = state.kinds.length, same = state.kinds.reduce((a, k) => a + +!k, 0), mb = target();
    parts.push(`<span>${pct(n - same, n)} of blocks differ${mb >= 0 && state.kinds[mb] ? `, this one in <b>${DIFF_LABELS[DIFF_KINDS[state.kinds[mb]]].toLowerCase()}</b>` : ""}</span>`);
  }
  $("scale").innerHTML = parts.join("");
}

function fit() {
  state.zoomed = false;
  const s = state.sides[0];
  if (!s || !cam.w) return;
  const w = s.index.mbW * 16, h = s.index.mbH * 16;
  cam.zoom = Math.min(cam.w / w, cam.h / h);
  cam.x = (w - cam.w / cam.zoom) / 2, cam.y = (h - cam.h / cam.zoom) / 2;
  redraw("picture");
}

/** Zoom by a factor, keeping the point at px, py where it is. */
function zoom(f: number, px = cam.w / 2, py = cam.h / 2) {
  const x = cam.x + px / cam.zoom, y = cam.y + py / cam.zoom;
  state.zoomed = true;
  cam.zoom = Math.max(0.1, Math.min(40, cam.zoom * f));
  cam.x = x - px / cam.zoom, cam.y = y - py / cam.zoom;
  redraw("picture");
}

function blockAt(px: number, py: number): number {
  const s = front(), x = Math.floor((cam.x + px / cam.zoom) / 16), y = Math.floor((cam.y + py / cam.zoom) / 16);
  return s && x >= 0 && y >= 0 && x < s.index.mbW && y < s.index.mbH ? y * s.index.mbW + x : -1;
}

function resize() {
  const box = $("stage");
  cam.w = box.clientWidth || 640, cam.h = box.clientHeight || 480, cam.dpr = window.devicePixelRatio || 1;
  if (!state.zoomed) fit();
  redraw("picture", "timeline");
}

// ---------- panel ----------

function renderPanel() {
  const box = $("panel"), s = front();
  for (const t of ["block", "frame", "stream"]) $(`tab-${t}`).setAttribute("aria-selected", String(t === state.tab));
  if (!s) return;
  const other = state.sides.find((x) => x !== s) ?? null, mb = target(), d = state.diffs[state.shown]?.counts ?? null;
  if (state.tab === "stream") {
    const known = state.diffs.filter((x) => x) as { counts: number[] }[];
    const totals = known.length ? DIFF_KINDS.map((_, k) => known.reduce((a, x) => a + x.counts[k], 0)) : null;
    const pics = state.sides[0].index.pics, first = comparing() ? pics.find((p) => (state.diffs[p.display]?.first ?? -1) >= 0) : undefined, at = first && state.diffs[first.display]!.first;
    box.innerHTML = streamPanel(state.sides, first ? `They first part ways, in coding order, at frame ${first.display}, block ${at! % s.index.mbW},${Math.floor(at! / s.index.mbW)}.` : null, totals, state.open);
  } else if (!s.view) box.innerHTML = `<p class="note">${state.shown < 0 ? "Reading the frame…" : "This stream has no such frame."}</p>`;
  else if (state.tab === "frame") box.innerHTML = framePanel(s, other, d, state.open);
  else if (mb < 0) box.innerHTML = `<p class="note">Point at a block in the picture to see how it was coded. Click to keep it here while you move on.</p>`;
  else {
    const mine = (x: Side | null) => x?.detail?.mb === mb && x.detail.id === x.view?.id ? x.detail : null;
    // Its detail is on the way and will draw the panel; blanking it meanwhile would only flicker.
    if (!mine(s) && asking && box.querySelector(".ih")) return;
    const p = blockPanel({
      side: s, other, mb, detail: mine(s), otherDetail: mine(other), kind: state.kinds ? state.kinds[mb] : -1, pinned: mb === state.pin,
      open: state.open, everyElement: state.everyElement, coefBlock: state.coefBlock,
    });
    box.innerHTML = p.html;
    paintThumbs(s, p.thumbs);
  }
}

function paintThumbs(s: Side, thumbs: Thumb[]) {
  for (const t of thumbs) {
    const cv = $("panel").querySelector<HTMLCanvasElement>(`canvas[data-thumb="${t.key}"]`);
    if (!cv) continue;
    const px = s.pixels, p = t.what === "ref" ? reference(s, t.id) : t.what === "residual" ? px?.pre : px?.[t.what];
    if (p) paintThumb(cv, t, p, t.what === "residual" ? px!.pred : null);
  }
}

function reference(s: Side, id: number): Planes | null {
  if (id < 0) return null;
  const old = s.refs.get(id);
  if (old !== undefined) {
    s.refs.delete(id), s.refs.set(id, old);
    return old;
  }
  s.refs.set(id, null);
  s.client.call("reference", id).then((p) => {
    if (!p) return void s.refs.delete(id);
    s.refs.set(id, p);
    for (const k of s.refs.keys()) if (s.refs.size > REFS_KEPT) s.refs.delete(k);
    if (state.tab === "block") redraw("panel");
  }, () => s.refs.delete(id));
  return null;
}

/** Draw a crop; samples outside the picture repeat its edge, as they do for motion compensation. */
function paintThumb(cv: HTMLCanvasElement, t: Thumb, p: Planes, minus: Planes | null) {
  const crop = (q: Planes): Planes => {
    const cut = (a: Samples, w: number, h: number, x0: number, y0: number, cw: number, ch: number) =>
      Uint16Array.from({ length: cw * ch }, (_, i) => a[Math.max(0, Math.min(h - 1, y0 + Math.floor(i / cw))) * w + Math.max(0, Math.min(w - 1, x0 + i % cw))]);
    const x = t.x & ~1, y = t.y & ~1, w = t.w + 2 & ~1, h = t.h + 2 & ~1, cx = x >> 1, cy = y >> 1;
    return Object.assign(Object.create(Planes.prototype), {
      w, h, depth: q.depth, y: cut(q.y, q.w, q.h, x, y, w, h), u: cut(q.u, q.w >> 1, q.h >> 1, cx, cy, w >> 1, h >> 1), v: cut(q.v, q.w >> 1, q.h >> 1, cx, cy, w >> 1, h >> 1),
    });
  };
  const a = crop(p), tmp = document.createElement("canvas"), g = tmp.getContext("2d")!, dpr = window.devicePixelRatio || 1, N = Math.round(96 * dpr), z = N / t.w;
  tmp.width = a.w, tmp.height = a.h;
  const img = g.createImageData(a.w, a.h);
  if (minus) differenceToRgba(a, crop(minus), 4, img.data);
  else planesToRgba(a, img.data, p.h >= 720);
  g.putImageData(img, 0, 0);
  cv.width = cv.height = N;
  const out = cv.getContext("2d")!, dx = t.x & 1, dy = t.y & 1;
  out.imageSmoothingEnabled = false;
  out.drawImage(tmp, -dx * z, -dy * z, a.w * z, a.h * z);
  for (const [color, width] of [["rgba(0,0,0,.6)", 3], ["#fff", 1.2]] as const) {
    out.strokeStyle = color, out.lineWidth = width * dpr;
    for (const [x, y, w, h] of t.outlines) out.strokeRect((x - t.x) * z, (y - t.y) * z, w * z, h * z);
  }
}

// ---------- clips ----------

/** Whether the overview of all clips is what there is to see. */
const overview = () => !!library && !library.at && !state.sides.length;

function renderClips() {
  if (!library) return;
  const box = $("clips"), was = (document.activeElement as HTMLElement | null)?.dataset ?? {}, wide = () => box.querySelector<HTMLElement>(".by-clip");
  const { act, value } = was, left = wide()?.scrollLeft ?? 0, tall = () => [...box.querySelectorAll<HTMLElement>(".tall")], tops = tall().map((e) => e.scrollTop);
  box.innerHTML = clipsPage(library.results, library.view);
  const table = wide();
  if (table) table.scrollLeft = left;
  tall().forEach((e, i) => e.scrollTop = tops[i] ?? 0);
  // The button just used was replaced by its successor.
  if (act) [...box.querySelectorAll<HTMLElement>("[data-act]")].find((b) => b.dataset.act === act && b.dataset.value === value)?.focus({ preventScroll: true });
}

function renderCrumb() {
  const at = library?.at, html = !library || overview() ? "" : `<button type="button" class="btn" data-act="up">← All clips</button>` +
    (at ? `<b>${esc(at.clip.name)}</b>${at.clip.points.length > 1 ? rateSwitch(library.results, at.rate, at.clip.points.map((p) => p.rate)) : ""}` : "");
  const box = $("crumb");
  box.hidden = !html;
  if (box.dataset.html === html) return;
  box.innerHTML = box.dataset.html = html;
}

/** Where we are is in the address, so that the browser's back button and bookmarks work. */
function toOverview() {
  if (location.hash.length > 1) location.hash = "";
  else navigate();
}

function clipsClick(e: Event) {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-act]"), l = library;
  if (!b || !l) return;
  const { act, value = "" } = b.dataset, v = l.view;
  if (act === "up") return toOverview();
  if (act === "rate" && l.at) return void (location.hash = anchorOf(l.at.clip, +value));
  if (act === "rate") v.rate = +value;
  else if (act === "size") v.size = value;
  else if (act === "sort") v.down = v.sort === value && !v.down, v.sort = value;
  else if (act === "open") v.open.delete(value) || v.open.add(value);
  renderClips();
}

/** Read a graph off at the pointer. */
function clipsPoint(e: PointerEvent) {
  const f = (e.target as Element).closest?.("svg.rd")?.closest<HTMLElement>("figure"), c = f && library?.results.clips.find((x) => x.name === f.dataset.clip);
  for (const x of $("clips").querySelectorAll<HTMLElement>(".probing")) if (x !== f) x.classList.remove("probing"), x.querySelector<HTMLElement>(".tip")!.hidden = true;
  if (!f || !c) return;
  const svg = f.querySelector<SVGSVGElement>("svg")!, box = svg.getBoundingClientRect(), p = probe(c, (e.clientX - box.left) / box.width), tip = f.querySelector<HTMLElement>(".tip")!;
  f.classList.add("probing");
  svg.querySelector(".probe")!.innerHTML = p.marks;
  tip.innerHTML = p.text;
  tip.hidden = false;
  // The curves rise, which leaves the upper left free, and the lower right.
  tip.classList.toggle("low", !p.right);
}

/** Go where the address says: to the streams of a clip, or to the overview. */
async function navigate() {
  const l = library;
  if (!l) return;
  const want = location.hash.slice(1), was = l.at, box = $("clips");
  if (overview()) l.scroll = [box.scrollTop, scrollY];
  l.at = null;
  for (const clip of l.results.clips) for (const { rate } of clip.points) if (anchorOf(clip, rate) === want) l.at = { clip, rate };
  // At another rate of the same clip, stay with the frame and the part of the picture.
  const same = was && was.clip.name === l.at?.clip.name, { frame } = state;
  trip.abort();
  const { signal } = trip = new AbortController();
  for (const s of state.sides.splice(0)) s.client.close();
  if (!same) state.zoomed = false;
  arrange();
  say("");
  if (!l.at) {
    renderClips();
    box.scrollTop = l.scroll[0];
    scrollTo(0, l.scroll[1]);
    return;
  }
  if (same) state.frame = frame;
  else scrollTo(0, 0);
  const { clip, rate } = l.at, p = clip.points.find((x) => x.rate === rate)!, encodes = p.b ? [p.a, p.b] : [p.a], problems: string[] = [];
  const file = (path: string) => ({ name: path.split("/").pop()!, url: l.files + path });
  const get = async (what: string, list: Carried[], how: (c: Carried, signal: AbortSignal) => Promise<Named> = fetched) => {
    if (!list.length || signal.aborted) return;
    if (!problems.length) say(`Fetching ${what} of ${clip.name}…`);
    try {
      const files = await Promise.all(list.map((c) => how(c, signal)));
      if (!signal.aborted) problems.push(...await take(files));
    } catch (e) {
      problems.push(`${messageOf(e)}.`);
    }
    if (!signal.aborted) say(problems.join(" "), problems.length > 0);
  };
  // The large ones last, as there is something to see before they are here.
  const named = async (c: Carried, signal: AbortSignal) => ({ ...await fetched(c, signal), from: encodes.find((e) => file(e.stream).url === (c as { url: string }).url)?.stream });
  await get(encodes.length > 1 ? "the streams" : "the stream", encodes.map((e) => file(e.stream)), named);
  if (!state.sides.length) return;
  await get("the trace", encodes.flatMap((e) => e.trace ? [file(e.trace)] : []));
  const playable = l.playable && new URL(l.playable + encodeURIComponent(clip.name), location.href).href;
  const quality = l.quality && new URL(`${l.quality}${encodeURIComponent(clip.name)}/`, location.href).href;
  const source = async (c: Carried, signal: AbortSignal) => {
    const f = await left(c, signal);
    return f.data instanceof Blob ? f : { ...f, data: { ...f.data, quality, playable } };
  };
  if (clip.source && l.sources) await get("the source", [{ name: clip.name, url: l.sources + encodeURIComponent(clip.name) }], source);
}

const POLL_MS = 2000;
/** Take over what a server still measuring has got done meanwhile. */
async function keepUp(l: Library, url: string) {
  while (l.results.pending) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    try {
      const results: Results = await readResults(url), news = results.pending !== l.results.pending;
      l.results = results;
      if (!l.view.rate) l.view = firstView(results);
      if (news && overview()) renderClips();
    } catch (e) {
      return complain(e, "The server no longer answers: ");
    }
  }
}
const readResults = async (url: string) => JSON.parse(await (await fetched({ name: "results", url })).data.text());

async function openLibrary(c: NonNullable<typeof carried.CLIPS>) {
  say("Reading the results…");
  try {
    const results: Results = await readResults(c.results);
    if (results.version !== RESULTS_VERSION) throw new Error(`the results are of version ${results.version}, this page reads version ${RESULTS_VERSION}`);
    if (!results.clips.length && !results.pending) {
      const why = results.skipped.slice(0, 5).map((s) => `${s.name} ${s.reason}`).join("; ");
      throw new Error(results.configs[0].dir === undefined ? "the results have no clips yet; reload once one is finished" : `no two streams could be compared${why && `: ${why}`}`);
    }
    library = { results, files: c.files, sources: c.sources ?? "", quality: c.quality ?? "", playable: c.playable ?? "", view: firstView(results), at: null, scroll: [0, 0] };
  } catch (e) {
    return say(messageOf(e), true);
  }
  addEventListener("hashchange", navigate);
  navigate();
  keepUp(library, c.results);
}

// ---------- controls ----------

function options(id: string, groups: Map<string, { key: string; label: string }[]>, first?: string) {
  const el = select(id), was = el.value, opt = (o: { key: string; label: string }) => `<option value="${esc(o.key)}">${esc(o.label)}</option>`;
  const html = (first ? `<option value="">${first}</option>` : "") + [...groups].map(([g, l]) => g ? `<optgroup label="${g}">${l.map(opt).join("")}</optgroup>` : l.map(opt).join("")).join("");
  if (el.dataset.html === html) return;
  el.dataset.html = html;
  el.innerHTML = html;
  if ([...groups.values()].some((l) => l.some((o) => o.key === was))) el.value = was;
}

const press = (id: string, on: boolean) => $(id).setAttribute("aria-pressed", String(on));

function renderNav() {
  const n = frames();
  input("frame-no").value = String(state.frame), input("frame-no").max = String(Math.max(0, n - 1));
  $("frame-of").textContent = `of ${n ? n - 1 : 0}`;
}

function renderControls() {
  const any = state.sides.length > 0;
  $("empty").hidden = any || !!library, $("work").hidden = !any, $("timeline").hidden = !any;
  $("clips").hidden = !overview();
  $("add-label").textContent = any ? "Add files" : library ? "Open files" : "Choose files";
  renderCrumb();
  const at = library?.at?.clip, cut = $("tl-cut");
  cut.hidden = !at || !isCut(at);
  if (at && isCut(at)) cut.innerHTML = `The first ${at.frames} of the clip's ${at.total} frames; only these were encoded.${library!.results.configs[0].dir === undefined ? " <code>deno task clips --frames 0</code> encodes them all." : ""}`;
  $("views").hidden = !comparing() && !state.source;
  $("view-0").textContent = comparing() ? "A" : "Stream";
  $("view-1").hidden = $("ov-diff-l").hidden = !comparing();
  $("view-2").hidden = !state.source;
  for (const id of ["ov-part", "ov-type", "ov-mv", "ov-diff", "base", "layer"]) ($(id) as HTMLInputElement | HTMLSelectElement).disabled = state.original || playing();
  $("play").textContent = playing() ? "Pause" : "Play";
  const chip = (tag: string, text: string) => `<span class="chip">${tag ? `<b>${tag}</b>` : ""}<span>${text}</span><button type="button" data-remove="${tag || "A"}" aria-label="Close ${esc(text)}">×</button></span>`;
  $("files").innerHTML = state.sides.map((s) => chip(s.tag, esc(s.name) + (s.traceName ? ` <small>+ ${esc(s.traceName)}</small>` : ""))).join("") +
    (state.source ? `<span class="chip"><span>source: ${esc(state.source.name)}</span></span>` : "");
  [0, 1].forEach((v) => press(`view-${v}`, !state.original && state.view === v));
  press("view-2", state.original);
  press("scale-bits", !state.share), press("scale-share", state.share);
  press("order-shown", !state.coded), press("order-coded", state.coded);
  options("track", new Map([["", TRACKS.filter((t) => t.when())]]), "None");
  options("base", new Map([["", BASES.filter((b) => b.when())]]));
  const groups = new Map<string, { key: string; label: string }[]>([["", [{ key: "tint", label: "Kind of prediction" }]]]);
  for (const l of layers()) groups.set(l.group, [...groups.get(l.group) ?? [], l]);
  options("layer", groups, "None");
  renderNav();
}

let asked = 0;
/** Show A, B or, as the third, the source. The panel stays with the stream shown last. */
function setView(v: number) {
  if (v === 1 && !comparing() || v === 2 && !state.source) return;
  const p = state.player;
  asked = v;
  if (v === 2 && playing() && !p!.has("source")) {
    // It may take a while, and something else be wanted by then.
    return void addSourceTrack(p!).then(() => p === state.player && playing() && p!.has("source") && asked === 2 && setView(2)).catch(complain);
  }
  state.original = v === 2;
  if (v < 2) state.view = v;
  if (p?.playing) p.show(onShow());
  renderControls();
  redraw("picture", "panel");
}

const click = (id: string, f: () => void) => $(id).addEventListener("click", f);

function connect() {
  const pick = input("pick");
  pick.addEventListener("change", () => {
    load([...pick.files ?? []].map((f) => ({ name: f.name, data: f })));
    pick.value = "";
  });
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    document.body.classList.add("dropping");
  });
  document.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) document.body.classList.remove("dropping");
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    document.body.classList.remove("dropping");
    load([...e.dataTransfer?.files ?? []].map((f) => ({ name: f.name, data: f })));
  });
  $("files").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-remove]");
    if (b) remove(b.dataset.remove!);
  });

  for (const id of ["clips", "crumb"]) $(id).addEventListener("click", clipsClick);
  // Scrolling moves the graphs under a pointer at rest, which only pointerover tells.
  for (const type of ["pointermove", "pointerover", "pointerleave"] as const) $("clips").addEventListener(type, clipsPoint);

  click("prev", () => step(-1)), click("next", () => step(1));
  input("frame-no").addEventListener("change", () => go(Math.round(+input("frame-no").value) || 0));
  [0, 1, 2].forEach((v) => click(`view-${v}`, () => setView(v)));
  click("play", play);
  $("speed").addEventListener("change", () => {
    if (state.player) state.player.speed = +select("speed").value;
  });
  const toggle = (id: string, f: () => void) => click(id, () => (f(), renderControls(), follow(), redraw("timeline")));
  toggle("scale-bits", () => state.share = false), toggle("scale-share", () => state.share = true);
  toggle("order-shown", () => state.coded = false), toggle("order-coded", () => state.coded = true);
  click("tl-in", () => zoomTimeline(1.5)), click("tl-out", () => zoomTimeline(1 / 1.5)), click("tl-fit", () => zoomTimeline(0));
  select("track").addEventListener("change", () => redraw("timeline"));
  for (const id of ["ov-part", "ov-type", "ov-mv", "ov-diff", "base", "layer"]) $(id).addEventListener("change", () => redraw("picture"));
  click("zoom-in", () => zoom(1.5)), click("zoom-out", () => zoom(1 / 1.5)), click("zoom-fit", fit);
  for (const t of ["block", "frame", "stream"]) click(`tab-${t}`, () => (state.tab = t, redraw("panel"), detail()));

  const box = $("tl"), columnUnder = (e: PointerEvent | MouseEvent) => {
    const i = columnAt({ scroll: box.scrollLeft, col: colWidth(), columns: columns() }, e.clientX - box.getBoundingClientRect().left);
    return i < 0 ? -1 : columns()[i];
  };
  box.addEventListener("scroll", () => redraw("timeline"));
  box.addEventListener("pointermove", (e) => (state.tlHover = columnUnder(e), redraw("timeline")));
  box.addEventListener("pointerleave", () => (state.tlHover = -1, redraw("timeline")));
  box.addEventListener("click", (e) => {
    const f = columnUnder(e);
    if (f >= 0) go(f);
  });

  connectPicture();

  const panel = $("panel");
  panel.addEventListener("toggle", (e) => {
    const d = e.target as HTMLDetailsElement;
    if (d.dataset?.sec) state.open.set(d.dataset.sec, d.open);
  }, true);
  panel.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement;
    if (t.id === "every-element") state.everyElement = t.checked;
    else if (t.id === "coef-block") state.coefBlock = +t.value;
    else return;
    redraw("panel");
  });
  document.addEventListener("keydown", key);

  new ResizeObserver(resize).observe($("stage"));
  new ResizeObserver(() => redraw("timeline")).observe($("tl"));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readTheme);
  new MutationObserver(readTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

function connectPicture() {
  const cv = $("cv"), down = new Map<number, [number, number]>();
  let moved = false;
  const at = (e: PointerEvent | WheelEvent): [number, number] => {
    const r = cv.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const spread = () => {
    const [a, b] = [...down.values()];
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  };
  cv.addEventListener("pointerdown", (e) => {
    if (!down.size) moved = false;
    down.set(e.pointerId, at(e));
    cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener("pointermove", (e) => {
    const p = at(e), was = down.get(e.pointerId);
    if (!was) return point(blockAt(...p));
    if (!moved && Math.hypot(p[0] - was[0], p[1] - was[1]) < 4) return;
    moved = true;
    const before = down.size === 2 ? spread() : 0;
    down.set(e.pointerId, p);
    if (before) return zoom(spread() / before, ...p);
    state.zoomed = true;
    cam.x -= (p[0] - was[0]) / cam.zoom, cam.y -= (p[1] - was[1]) / cam.zoom;
    redraw("picture");
  });
  cv.addEventListener("pointerup", (e) => {
    if (!down.delete(e.pointerId) || moved) return;
    const mb = blockAt(...at(e));
    pin(mb === state.pin ? -1 : mb);
  });
  cv.addEventListener("pointercancel", (e) => down.delete(e.pointerId));
  cv.addEventListener("pointerleave", () => point(-1));
  cv.addEventListener("wheel", (e) => {
    // Where the page itself scrolls, the wheel is for that.
    if (!e.ctrlKey && !matchMedia("(min-width: 921px)").matches) return;
    e.preventDefault();
    zoom(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : e.ctrlKey ? 0.01 : 0.002)), ...at(e));
  }, { passive: false });
}

function key(e: KeyboardEvent) {
  const t = e.target as HTMLElement;
  if (e.ctrlKey || e.metaKey || e.altKey || !state.sides.length || t.tagName === "SELECT" || t.tagName === "INPUT" && (t as HTMLInputElement).type !== "checkbox") return;
  const arrows: Record<string, number[]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (e.shiftKey && arrows[e.key]) {
    const { mbW, mbH } = state.sides[0].index, [dx, dy] = arrows[e.key], from = Math.max(0, target());
    const x = Math.max(0, Math.min(mbW - 1, from % mbW + dx)), y = Math.max(0, Math.min(mbH - 1, Math.floor(from / mbW) + dy));
    pin(y * mbW + x);
  } else if (e.key === " " && t.tagName !== "BUTTON" && t.tagName !== "INPUT") play();
  else if (e.key === "ArrowLeft") step(-1);
  else if (e.key === "ArrowRight") step(1);
  else if (e.key === "Home") step(-Infinity);
  else if (e.key === "End") step(Infinity);
  else if (e.key === "n" || e.key === "N") nextDifference(e.shiftKey ? -1 : 1);
  else if (e.key === "x") setView(state.view === 0 ? 1 : 0);
  else if ("123".includes(e.key)) setView(+e.key - 1);
  else if (e.key === "+" || e.key === "=") zoom(1.5);
  else if (e.key === "-") zoom(1 / 1.5);
  else if (e.key === "0") fit();
  else if (e.key === "Escape") pin(-1);
  else return;
  e.preventDefault();
}

// ---------- start ----------

/** A file the page brings along: fetched from the server that sent it, or gzipped and in base64 inside it. */
type Carried = { name: string; url: string } | { name: string; gz: string };
const carried = globalThis as { PRELOAD?: Carried[]; EXAMPLE?: Carried[]; CLIPS?: { results: string; files: string; sources?: string; quality?: string; playable?: string } };

/** Unpacks into many blobs, as the trace of a long clip is more than a page may hold in one piece. */
async function unzipped(b: Blob): Promise<Blob> {
  const parts: Blob[] = [];
  let held: BlobPart[] = [], size = 0;
  const flush = () => {
    parts.push(new Blob(held));
    held = [], size = 0;
  };
  await b.stream().pipeThrough(new DecompressionStream("gzip")).pipeTo(new WritableStream({
    write(d) {
      held.push(d);
      if ((size += d.length) >= 1 << 26) flush();
    },
  }));
  flush();
  return new Blob(parts);
}
async function fetched(c: Carried, signal?: AbortSignal): Promise<Named<Blob>> {
  if ("url" in c) {
    const r = await fetch(c.url, { signal });
    if (!r.ok) throw new Error(`${c.name}: the server answered ${r.status}`);
    const data = await r.blob();
    return c.name.endsWith(".gz") ? { name: c.name.slice(0, -3), data: await unzipped(data) } : { name: c.name, data };
  }
  return { name: c.name, data: await unzipped(new Blob([Uint8Array.from(atob(c.gz), (x) => x.charCodeAt(0))])) };
}
/** A source, which takes gigabytes, stays where it is if the server sends parts of it. */
async function left(c: Carried, signal?: AbortSignal): Promise<Named> {
  if ("url" in c) {
    const url = new URL(c.url, location.href).href, r = await fetch(url, { headers: { range: "bytes=0-0" }, signal });
    const size = Number(/\/(\d+)$/.exec(r.headers.get("content-range") ?? "")?.[1]);
    await r.body?.cancel();
    if (r.status === 206 && size) return { name: c.name, data: { url, size } };
  }
  return fetched(c, signal);
}
const bring = (l: Carried[]) => Promise.all(l.map((c) => c.name.endsWith(".y4m") ? left(c) : fetched(c))).then(load).catch((e) => say(messageOf(e), true));

readTheme();
connect();
resize();
renderControls();
$("legend").innerHTML = GROUPS.map((g, i) => `<span><i class="sw g${i}"></i>${GROUP_LABELS[g]}</span>`).join("");
if (carried.EXAMPLE) {
  $("example").hidden = false;
  click("example", () => bring(carried.EXAMPLE!));
}
if (carried.PRELOAD) bring(carried.PRELOAD);
if (carried.CLIPS) openLibrary(carried.CLIPS);

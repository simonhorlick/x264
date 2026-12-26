// Plays the streams and their source with the browser's own decoder, all in step, so that one can be swapped for another on the way.

interface Track {
  video: HTMLVideoElement;
  url: string;
}
export interface Playing {
  /** Which of the tracks is on show. */
  key: string;
  video: HTMLVideoElement;
  frame: number;
}

/** Seconds that tracks may be apart before one is moved, and up to which small differences are left alone. */
const JUMP = 0.25, NEAR = 0.004;
/** How often to see whether playing keeps up, the share of the frames that is good enough, and how many times in a row it may be less. */
const CHECK_MS = 1000, ENOUGH = 0.8, PATIENCE = 2;
/** How long a file may take to be ready. */
const READY_MS = 20000;

const nameOf = (key: string) => key === "source" ? "the source" : `stream ${key}`;

export class Player {
  private readonly tracks = new Map<string, Track>();
  private readonly adding = new Map<string, Promise<void>>();
  private readonly spare: HTMLVideoElement[] = [];
  private key = "";
  private rate = 1;
  /** Counts starts and stops, and what is being followed, to tell what was overtaken. */
  private run = 0;
  private watching = 0;
  /** Between asking for a start and the first frame. */
  private starting = false;
  /** Only the track on show is played, as several at once were too much. */
  private solo = false;
  private slow = 0;
  /** Frames shown, and frames the screen could have shown, since the last check. */
  private count = 0;
  private ticks = 0;
  private closed = false;
  playing = false;
  /** Frame on show. */
  frame = 0;

  /**
   * `shown` is called for every frame that is, `failed` when the browser cannot go on, and `ranOn` when a
   * video that was told to stop at one frame still got to another.
   * To be made when the user asks for it: phones let only videos play that were there and loading at that time.
   */
  constructor(private readonly fps: number, private readonly frames: number, private readonly shown: (p: Playing) => void, private readonly failed: (why: string) => void, private readonly ranOn: (from: number, to: number) => void) {
    for (let i = 0; i < 3; i++) this.spare.push(this.element());
  }

  private element() {
    const v = document.createElement("video");
    // Without sound and inline is what phones demand of a video that starts by itself.
    v.muted = v.playsInline = v.loop = true, v.preload = "auto", v.className = "track";
    document.body.append(v);
    v.load();
    return v;
  }

  has = (key: string) => this.tracks.has(key);

  /** Add a track, whose file is asked for if it is not there or on the way yet. */
  add(key: string, file: () => Promise<Blob>): Promise<void> {
    if (this.has(key)) return Promise.resolve();
    const old = this.adding.get(key);
    if (old) return old;
    const p: Promise<void> = file().then((f) => this.open(key, f, () => this.adding.get(key) === p)).finally(() => {
      if (this.adding.get(key) === p) this.adding.delete(key);
    });
    this.adding.set(key, p);
    return p;
  }

  private async open(key: string, file: Blob, wanted: () => boolean) {
    if (this.closed || !wanted()) return;
    const video = this.spare.pop() ?? this.element(), url = URL.createObjectURL(file), why = () => video.error?.message ? `: ${video.error.message}` : "";
    const dispose = () => {
      video.pause(), video.removeAttribute("src"), video.load(), video.remove();
      URL.revokeObjectURL(url);
    };
    try {
      await new Promise<void>((ok, no) => {
        const timer = setTimeout(() => no(new Error(`this browser does not get ${nameOf(key)} ready to play`)), READY_MS);
        video.addEventListener("loadeddata", () => (clearTimeout(timer), ok()), { once: true });
        video.addEventListener("error", () => (clearTimeout(timer), no(new Error(`this browser cannot play ${nameOf(key)}${why()}`))), { once: true });
        video.src = url;
        // Some load only the header by themselves.
        video.load();
      });
    } catch (e) {
      dispose();
      throw e;
    }
    if (this.closed || !wanted()) return dispose();
    video.addEventListener("error", () => {
      if (this.tracks.get(key)?.video !== video) return;
      const was = this.playing;
      this.remove(key);
      if (was) this.failed(`playing ${nameOf(key)} stopped at frame ${this.frame}${why()}`);
    });
    this.tracks.set(key, { video, url });
    if (this.playing && !this.starting && !this.solo) await this.join(video);
  }

  /** Take a track out, or see to it that one on the way is not taken in. */
  remove(key: string) {
    this.adding.delete(key);
    const t = this.tracks.get(key);
    if (!t) return;
    this.tracks.delete(key);
    t.video.pause(), t.video.removeAttribute("src"), t.video.load(), t.video.remove();
    URL.revokeObjectURL(t.url);
  }

  private get videos() {
    return [...this.tracks.values()].map((t) => t.video);
  }

  /** Aim at the middle of a frame, as its start may be rounded to the one before. */
  private seek(v: HTMLVideoElement, frame: number) {
    return new Promise<void>((ok) => {
      const to = (frame + 0.5) / this.fps;
      if (Math.abs(v.currentTime - to) < 0.2 / this.fps && !v.seeking) return ok();
      v.addEventListener("seeked", () => ok(), { once: true });
      v.addEventListener("emptied", () => ok(), { once: true });
      v.currentTime = to;
    });
  }

  /** Have one more video play along. */
  private async join(v: HTMLVideoElement) {
    v.playbackRate = this.rate;
    await this.seek(v, this.frame);
    if (this.playing) await v.play();
  }

  get speed() {
    return this.rate;
  }
  set speed(r: number) {
    this.rate = r;
    // How many frames were due cannot be told for a time in which it changed.
    this.slow = 0, this.count = NaN;
    for (const v of this.videos) v.playbackRate = r;
  }

  /** Put a track on show, while playing or not. */
  async show(key: string) {
    if (key === this.key || !this.has(key)) return;
    this.key = key;
    // One that is about to start looks at the key by itself.
    if (!this.playing || this.starting) return;
    const run = this.run, watching = ++this.watching, v = this.tracks.get(key)!.video, current = () => run === this.run && watching === this.watching;
    if (v.paused) {
      try {
        await this.join(v);
      } catch (e) {
        if (current()) this.failed(String(e instanceof Error ? e.message : e));
        return;
      }
    }
    if (!current()) return;
    if (this.solo) for (const w of this.videos) if (w !== v) w.pause();
    this.watch();
  }

  async play(from: number) {
    const run = ++this.run;
    this.playing = this.starting = true;
    this.solo = false;
    this.frame = from >= this.frames - 1 ? 0 : from;
    try {
      await Promise.all(this.videos.map((v) => this.seek(v, this.frame)));
      if (run !== this.run) return;
      await Promise.all(this.videos.map((v) => v.play()));
    } catch (e) {
      if (run === this.run) this.failed(e instanceof Error ? e.message : String(e));
      return;
    }
    if (run !== this.run) return;
    this.starting = false;
    this.watching++;
    this.watch();
  }

  /** Follow the track on show, and keep the others with it. */
  private watch() {
    const v = this.tracks.get(this.key)?.video, run = this.run, watching = this.watching;
    if (!v) return;
    const current = () => run === this.run && watching === this.watching;
    let since = performance.now();
    this.slow = this.count = this.ticks = 0;
    const tick = () => {
      if (!current()) return;
      this.ticks++;
      requestAnimationFrame(tick);
    };
    const frameOf = (m: VideoFrameCallbackMetadata) => Math.min(this.frames - 1, Math.round(m.mediaTime * this.fps));
    const next = (now: number, m: VideoFrameCallbackMetadata) => {
      if (!this.playing && run + 1 === this.run && watching === this.watching) {
        // Frames that were on their way when it was told to stop. Large ones take a while.
        const from = this.frame;
        this.frame = frameOf(m);
        if (this.frame !== from) this.ranOn(from, this.frame);
        return void v.requestVideoFrameCallback(next);
      }
      if (!current()) return;
      this.count++;
      if (now - since > CHECK_MS) {
        const due = Math.min(this.ticks, this.fps * this.rate * (now - since) / 1000);
        this.slow = this.count < due * ENOUGH ? this.slow + 1 : 0;
        if (this.slow >= PATIENCE && !this.solo && this.videos.length > 1) {
          this.solo = true;
          for (const w of this.videos) if (w !== v) w.pause();
        }
        since = now, this.count = this.ticks = 0;
      }
      this.frame = frameOf(m);
      this.shown({ key: this.key, video: v, frame: this.frame });
      for (const w of this.videos) {
        if (w === v || w.seeking || w.paused) continue;
        // One may have started over already.
        let late = v.currentTime - w.currentTime;
        late -= v.duration * Math.round(late / v.duration);
        if (Math.abs(late) > JUMP) w.currentTime = v.currentTime;
        w.playbackRate = this.rate * (1 + (Math.abs(late) < NEAR ? 0 : Math.max(-0.1, Math.min(0.1, late * 2))));
      }
      v.requestVideoFrameCallback(next);
    };
    v.playbackRate = this.rate;
    requestAnimationFrame(tick);
    v.requestVideoFrameCallback(next);
  }

  /** Stop, and say at which frame. */
  pause(): number {
    this.run++;
    this.playing = this.starting = false;
    for (const v of this.videos) v.pause();
    return this.frame;
  }

  /** The picture last on show. */
  get still(): Playing | null {
    const t = this.tracks.get(this.key);
    return t ? { key: this.key, video: t.video, frame: this.frame } : null;
  }

  close() {
    this.pause();
    this.closed = true;
    for (const k of [...this.tracks.keys()]) this.remove(k);
    this.adding.clear();
    for (const v of this.spare.splice(0)) v.remove();
  }
}

// Measures two encodes of a clip against it and compares them.
import type { Clip, Point } from "./clips.ts";
import { fileSource } from "./files.ts";
import { About, aboutOf, blank, measureQuality, tally } from "./measure.ts";
import { Stream } from "./stream.ts";
import { Y4m } from "./y4m.ts";

export interface PairTask {
  /** The streams of A and B. */
  streams: string[];
  source: string;
}
export interface PairOutcome {
  clip: Pick<Clip, "width" | "height" | "fps" | "frames" | "total" | "source">;
  a: Point["a"];
  b: Point["a"];
  diff: number[];
  about: About[];
}

function run(t: PairTask): PairOutcome {
  using f = Deno.openSync(t.source);
  const source = new Y4m(fileSource(f)), streams = t.streams.map((p) => new Stream(Deno.readFileSync(p)));
  if (streams.some((s) => !s.sps || !s.pics.length)) throw new Error("a stream holds no pictures");
  // Their names are the business of whoever serves them.
  const encodes = streams.map(() => blank("")), diff = tally(streams, encodes)!, frames = streams[0].pics.length;
  streams.forEach((s, i) => measureQuality(s, encodes[i], source));
  return {
    clip: { width: source.width, height: source.height, fps: source.fps, frames, total: source.count, source: { path: t.source, bytes: source.length(frames) } },
    a: encodes[0], b: encodes[1], diff, about: streams.map(aboutOf),
  };
}

const scope = self as unknown as { onmessage: (e: MessageEvent<PairTask>) => void; postMessage(o: PairOutcome | { error: string }): void };
scope.onmessage = (e) => {
  try {
    scope.postMessage(run(e.data));
  } catch (x) {
    scope.postMessage({ error: x instanceof Error ? x.message : String(x) });
  }
};

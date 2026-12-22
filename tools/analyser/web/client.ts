import { Events, OpName, Ops, Reply, Request, serve } from "./engine.ts";

type Result<K extends OpName> = ReturnType<Ops[K]>;
type Handlers = { [K in keyof Events]?: (data: Events[K]) => void };

/** Start the worker from its source, which the page carries, or return null where that is forbidden. */
function startWorker(): Worker | null {
  const src = document.getElementById("worker-source")?.textContent;
  if (!src) return null;
  try {
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    return new Worker(url);
  } catch {
    return null;
  }
}

/** What calls fail with that were still waiting when their client was closed. */
export class Closed extends Error {}

/** Talks to the engine of one stream. */
export class Client {
  private send!: (r: Request) => void;
  private next = 1;
  private readonly waiting = new Map<number, { req: Request; ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private worker: Worker | null;
  readonly on: Handlers = {};

  constructor(useWorker = true) {
    this.worker = useWorker ? startWorker() : null;
    if (this.worker) this.listen(this.worker);
    else this.runHere();
  }

  private listen(worker: Worker) {
    let alive = false;
    worker.onmessage = (e: MessageEvent<Reply>) => {
      alive = true;
      this.receive(e.data);
    };
    // A content security policy blocks the worker after it was created. Nothing was answered yet, so start over here.
    worker.onerror = (e) => {
      if (alive) return this.failAll(new Error(e.message || "the decoder crashed"));
      this.worker = null;
      this.runHere();
      for (const { req } of this.waiting.values()) this.send(req);
    };
    this.send = (r) => worker.postMessage(r);
  }

  private runHere() {
    const answer = serve((r) => this.receive(r));
    this.send = (r) => {
      setTimeout(() => answer(r), 0);
    };
  }

  private receive(r: Reply) {
    if ("event" in r) {
      (this.on[r.event] as ((d: unknown) => void) | undefined)?.(r.data);
      return;
    }
    const w = this.waiting.get(r.id);
    this.waiting.delete(r.id);
    if ("error" in r) w?.fail(new Error(r.error));
    else w?.ok(r.result);
  }

  private failAll(e: Error) {
    for (const w of this.waiting.values()) w.fail(e);
    this.waiting.clear();
  }

  call<K extends OpName>(op: K, ...args: Parameters<Ops[K]>): Promise<Result<K>> {
    const req: Request = { id: this.next++, op, args };
    return new Promise((ok, fail) => {
      this.waiting.set(req.id, { req, ok: ok as (v: unknown) => void, fail });
      this.send(req);
    });
  }

  close() {
    this.worker?.terminate();
    for (const k of Object.keys(this.on) as (keyof Events)[]) delete this.on[k];
    this.failAll(new Closed("the stream was closed"));
  }
}

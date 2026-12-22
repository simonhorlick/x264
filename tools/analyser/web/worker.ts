import { Reply, Request, serve } from "./engine.ts";

const scope = self as unknown as { onmessage: (e: MessageEvent<Request>) => void; postMessage(r: Reply): void };
const answer = serve((r) => scope.postMessage(r));
scope.onmessage = (e) => answer(e.data);

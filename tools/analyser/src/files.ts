// Files on disk, for what does not run in the page.
import type { ByteSource } from "./y4m.ts";

/** Reads parts of an open file. */
export function fileSource(f: Deno.FsFile): ByteSource {
  return {
    size: f.statSync().size,
    read(offset, length) {
      const b = new Uint8Array(length);
      let n = 0;
      f.seekSync(offset, Deno.SeekMode.Start);
      while (n < length) {
        const got = f.readSync(b.subarray(n));
        if (!got) break;
        n += got;
      }
      return b.subarray(0, n);
    },
  };
}

import { B_8x8, B_DIRECT, B_SKIP, D_16x16, D_16x8, D_8x16, I_PCM, P_8x8, P_SKIP, Pic } from "./pic.ts";

/** One motion-compensated block. Position and size in luma samples. */
export interface Block {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Vector taken from direct prediction or skip rather than coded. */
  derived: boolean;
  /** Per list, or null when the list is unused. Vectors in quarter samples. */
  use: [BlockRef | null, BlockRef | null];
}

export interface BlockRef {
  /** Index into the slice's reference list. */
  idx: number;
  /** Picture behind it, in coding order, -1 if missing. */
  pic: number;
  mv: [number, number];
  /** Coded vector difference; zero for derived blocks. */
  mvd: [number, number];
}

export const isSkip = (cls: number) => cls === P_SKIP || cls === B_SKIP;
export const isIntra = (cls: number) => cls <= I_PCM;

const HALVES: Record<number, number[]> = { [D_16x16]: [0, 0, 4, 4], [D_16x8]: [0, 0, 4, 2, 0, 2, 4, 2], [D_8x16]: [0, 0, 2, 4, 2, 0, 2, 4] };
const SUBS = [[0, 0, 1, 1, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1], [0, 0, 2, 1, 0, 1, 2, 1], [0, 0, 1, 2, 1, 0, 1, 2], [0, 0, 2, 2]];

/** Whether the 4x4 blocks in a square all move alike. Position and size in 4x4 blocks. */
function uniform(pic: Pic, mb: number, x: number, y: number, n: number): boolean {
  const { ref, mv } = pic, b0 = (y >> 1) * 2 + (x >> 1), m0 = mb * 64 + (y * 4 + x) * 2;
  for (let l = 0; l < 2; l++) {
    const r = ref[mb * 8 + l * 4 + b0], m = m0 + l * 32;
    for (let v = y; v < y + n; v++) {
      for (let u = x; u < x + n; u++) {
        if (ref[mb * 8 + l * 4 + (v >> 1) * 2 + (u >> 1)] !== r) return false;
        const i = mb * 64 + l * 32 + (v * 4 + u) * 2;
        if (r >= 0 && (mv[i] !== mv[m] || mv[i + 1] !== mv[m + 1])) return false;
      }
    }
  }
  return true;
}

/**
 * Visit the motion blocks of an inter macroblock, in 4x4 units. Direct blocks have no coded
 * shape, so they are reported as the largest square that moves as one.
 */
export function eachBlock(pic: Pic, mb: number, fn: (x: number, y: number, w: number, h: number, derived: boolean) => void) {
  const c = pic.cls[mb];
  if (isIntra(c) || c > B_SKIP) return;
  if (c === P_SKIP) return fn(0, 0, 4, 4, true);
  if ((c === B_SKIP || c === B_DIRECT) && uniform(pic, mb, 0, 0, 4)) return fn(0, 0, 4, 4, true);
  if (c !== P_8x8 && c !== B_8x8 && c !== B_SKIP && c !== B_DIRECT) {
    const p = HALVES[pic.part[mb]] ?? HALVES[D_16x16];
    for (let i = 0; i < p.length; i += 4) fn(p[i], p[i + 1], p[i + 2], p[i + 3], false);
    return;
  }
  for (let b = 0; b < 4; b++) {
    const x = (b & 1) * 2, y = b & 2;
    const direct = c === B_SKIP || c === B_DIRECT || !!(pic.direct[mb] >> b & 1);
    if (direct && uniform(pic, mb, x, y, 2)) fn(x, y, 2, 2, true);
    else {
      const p = SUBS[direct ? 0 : pic.sub[mb * 4 + b] & 3];
      for (let i = 0; i < p.length; i += 4) fn(x + p[i], y + p[i + 1], p[i + 2], p[i + 3], direct);
    }
  }
}

/** The motion blocks of an inter macroblock with everything about them; empty for intra. */
export function blocks(pic: Pic, mb: number): Block[] {
  const out: Block[] = [];
  eachBlock(pic, mb, (x, y, w, h, derived) => {
    const use = [0, 1].map((l): BlockRef | null => {
      const r = mb * 8 + l * 4 + (y >> 1) * 2 + (x >> 1), m = mb * 64 + l * 32 + (y * 4 + x) * 2;
      if (pic.ref[r] < 0) return null;
      return {
        idx: pic.ref[r], pic: pic.refPic[r], mv: [pic.mv[m], pic.mv[m + 1]],
        mvd: derived ? [0, 0] : [pic.mvdS[m], pic.mvdS[m + 1]],
      };
    }) as [BlockRef | null, BlockRef | null];
    out.push({ x: x * 4, y: y * 4, w: w * 4, h: h * 4, derived, use });
  });
  return out;
}

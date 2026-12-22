// Names and number formats shared by the panels and the canvases.
import { isSkip } from "../src/blocks.ts";
import { B_8x8, B_DIRECT, B_L0_L0, B_SKIP, CLASS_NAMES, D_16x8, D_8x16, I_16x16, I_4x4, I_8x8, I_PCM, P_8x8, P_L0, P_SKIP, Pic } from "../src/pic.ts";
import { GROUPS } from "../src/summary.ts";

export const GROUP_LABELS: Record<typeof GROUPS[number], string> = {
  mode: "Block types", intra: "Intra modes", ref: "References", mvd: "Motion vectors", cbp_qp: "CBP and QP", residual: "Residual",
  overhead: "Headers, overhead",
};

export const esc = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const int = (n: number) => Math.round(n).toLocaleString("en-US");
/** A number with a true minus sign, or a dash for no value. */
export const num = (n: number, d = 0) => Number.isNaN(n) ? "–" : n === Infinity ? "∞" : `${+n.toFixed(d) < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}`;
export const signed = (n: number, d = 0) => `${+n.toFixed(d) > 0 ? "+" : ""}${num(n, d)}`;
export const pct = (part: number, whole: number, d = 1) => whole ? `${(part / whole * 100).toFixed(d)}%` : "–";
/** Quarter samples as samples. */
export const pel = (v: number) => signed(v / 4, 2);
export const vec = (v: [number, number]) => `${pel(v[0])}, ${pel(v[1])}`;
/** Three or four significant characters, for axes and block labels. */
export function short(v: number, digits = 1): string {
  const a = Math.abs(v);
  if (Number.isNaN(v)) return "–";
  if (a >= 1e6) return `${num(v / 1e6, a < 1e7 ? 1 : 0)}M`;
  if (a >= 1e4) return `${num(v / 1e3, 0)}k`;
  if (a >= 1e3) return `${num(v / 1e3, a % 1000 ? 1 : 0)}k`;
  return num(v, a >= 100 || Number.isInteger(v) ? 0 : digits);
}
export function bytes(n: number): string {
  return n < 1e4 ? `${int(n)} B` : n < 1e6 ? `${(n / 1e3).toFixed(1)} kB` : `${(n / 1e6).toFixed(2)} MB`;
}

export const TYPE_NAMES: Record<string, string> = { I: "I-frame", i: "I-frame, not IDR", P: "P-frame", B: "B-frame, referenced", b: "B-frame, unreferenced" };

const shapeOf = (part: number) => part === D_16x8 ? "16×8" : part === D_8x16 ? "8×16" : "16×16";

/** Type and partition of a macroblock, as the inspector's title. */
export function blockName(pic: Pic, mb: number): string {
  const c = pic.cls[mb];
  if (c >= CLASS_NAMES.length) return "Not decoded";
  if (c === P_L0) return `P_L0 ${shapeOf(pic.part[mb])}`;
  if (c >= B_L0_L0 && c < B_8x8) {
    return shapeOf(pic.part[mb]) === "16×16" ? `${CLASS_NAMES[c].slice(0, 4)} 16×16` : `${CLASS_NAMES[c]} ${shapeOf(pic.part[mb])}`;
  }
  return CLASS_NAMES[c].replace("x", "×");
}

/** What fits on the block itself. */
export function blockTag(pic: Pic, mb: number): string {
  const c = pic.cls[mb];
  if (isSkip(c) || c > B_SKIP) return "";
  switch (c) {
    case I_4x4: return "I4";
    case I_8x8: return "I8";
    case I_16x16: return "I16";
    case I_PCM: return "PCM";
    case B_DIRECT: return "dir";
    case P_8x8: case B_8x8: return "8×8";
  }
  const shape = shapeOf(pic.part[mb]);
  if (shape !== "16×16") return shape;
  return c === P_L0 ? "16" : CLASS_NAMES[c].slice(2, 4);
}

export const isInferred = (c: number) => c === P_SKIP || c === B_SKIP || c === B_DIRECT;

export const I4_MODES = ["V", "H", "DC", "DDL", "DDR", "VR", "HD", "VL", "HU"];
export const I4_NAMES = ["vertical", "horizontal", "DC", "diagonal down-left", "diagonal down-right", "vertical-right", "horizontal-down",
  "vertical-left", "horizontal-up"];
export const I16_NAMES = ["vertical", "horizontal", "DC", "plane"];
export const CHROMA_NAMES = ["DC", "horizontal", "vertical", "plane"];

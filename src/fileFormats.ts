import builtinJson from "./fileFormats.json";
import type { GrammarRule } from "./api";
import { settings } from "./settings";

/** A file format (Tools › File Formats); mirrors `FileFormat` in `src-tauri/src/formats.rs`. */
export interface FileFormat {
  name: string;
  kind: "text" | "table" | "picture" | "hex" | "external";
  /** `;`-separated file name masks. */
  masks: string;
  grammar?: GrammarRule[];
  /** Grammar items that are unimportant by default. */
  unimportant?: string[];
  /** Format › Misc. */
  tabSize?: number;
  insertSpaces?: boolean;
  linesIndependent?: boolean;
  columnBased?: boolean;
  /** Format › Conversion. */
  convert?: { load?: string; save?: string; disableEditing?: boolean };
  charsPerLine?: number;
  trimTrailing?: boolean;
  spacesToTabs?: boolean;
  /** External format: commands with `%1` `%2` (files), `%3` (base) and `%4` (output). */
  external?: { quick?: string; compare?: string; merge?: string };
}

export const BUILTIN_FORMATS = builtinJson as FileFormat[];

/** The user's format list, or the built-in one. */
export const fileFormats = (): FileFormat[] => (settings.fileFormats?.length ? settings.fileFormats : BUILTIN_FORMATS);

const globCache = new Map<string, RegExp>();
function glob(mask: string): RegExp {
  let re = globCache.get(mask);
  if (!re) {
    re = new RegExp("^" + mask.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
    globCache.set(mask, re);
  }
  return re;
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** Whether a file name matches one of the `;`-separated masks (case-insensitive, `*` and `?`). */
export function matchesMasks(masks: string, path: string): boolean {
  const name = fileName(path);
  return masks.split(";").map((m) => m.trim()).filter(Boolean).some((m) => glob(m).test(name));
}

export function findFormat(path: string, list = fileFormats()): FileFormat | undefined {
  return path ? list.find((f) => matchesMasks(f.masks, path)) : undefined;
}

/** The text format of a comparison: a format chosen in the session, else the first side's match. */
export function textFormatFor(paths: string[], chosen?: string): FileFormat | undefined {
  const list = fileFormats();
  if (chosen) return list.find((f) => f.name === chosen && f.kind === "text");
  for (const p of paths) {
    if (!p) continue;
    const f = findFormat(p, list);
    if (f) return f.kind === "text" ? f : undefined;
  }
  return undefined;
}

/** Names of a format's grammar items, in order. */
export const grammarItems = (f: FileFormat | undefined): string[] => [...new Set((f?.grammar ?? []).map((r) => r.name))];

import type { GrammarRule } from "./api";

/** A run of a line claimed by a grammar rule: [start, end) in UTF-16 offsets. */
export interface Token {
  readonly start: number;
  readonly end: number;
  /** Grammar item name. */
  readonly name: string;
  readonly style: string;
}

type Compiled =
  | { readonly kind: "line"; readonly start: string }
  | { readonly kind: "block"; readonly start: string; readonly endRe: string; readonly single: boolean }
  | { readonly kind: "list"; readonly words: ReadonlySet<string>; readonly ci: boolean }
  | { readonly kind: "regex"; readonly re: string; readonly flags: string }
  | { readonly kind: "never" };

// One letter, digit or underscore: matches "a", "é", "7" and "_"; rejects "-" and " ".
// https://regex101.com/?regex=%5B%5Cp%7BL%7D%5Cp%7BN%7D_%5D&flags=u&testString=a%20-
const WORD = /[\p{L}\p{N}_]/u;
// A run of word characters at the sticky position: matches "abc1" in "abc1+x"; matches "" at "+".
// https://regex101.com/?regex=%5B%5Cp%7BL%7D%5Cp%7BN%7D_%5D*&flags=yu&testString=abc1%2Bx
const WORD_RUN = /[\p{L}\p{N}_]*/uy;
// Characters that need escaping in a regular expression: matches "*" and "."; rejects "a".
// https://regex101.com/?regex=%5B.*%2B%3F%5E%24%7B%7D()%7C%5B%5C%5D%5C%5C%2F%5D&flags=g&testString=a.*
const SPECIAL = /[.*+?^${}()|[\]\\/]/g;

const isWord = (c: string | undefined): boolean => !!c && WORD.test(c);
const escapeRe = (s: string): string => s.replace(SPECIAL, "\\$&");

/** Default colour of an item from its name, when the rule gives none. */
function styleOf(r: GrammarRule): string {
  if (r.style) return r.style;
  const n = r.name.toLowerCase();
  const byName: readonly [string, string][] = [["comment", "comment"], ["string", "string"], ["char", "string"], ["number", "number"], ["keyword", "keyword"], ["directive", "keyword"]];
  return byName.find(([k]) => n.includes(k))?.[1] ?? "other";
}

function compile(r: GrammarRule): Compiled {
  try {
    if (r.kind === "line" && r.start) return { kind: "line", start: r.start };
    if (r.kind === "block" && r.start && r.end) {
      // Lazily skips escaped characters up to the first end token: for `"` with escape `\` it
      // matches `a\"b"` in `a\"b" c` and rejects `a\"b`; a builder like `(?:\\[^]|[^])*?"`.
      // https://regex101.com/?regex=(%3F%3A%5C%5C%5B%5E%5D%7C%5B%5E%5D)*%3F%22&flags=y&testString=a%5C%22b%22%20c
      const body = r.escape ? `(?:${escapeRe(r.escape)}[^]|[^])*?` : "[^]*?";
      const endRe = body + escapeRe(r.end);
      sticky(endRe, "y");
      return { kind: "block", start: r.start, endRe, single: !!r.singleLine };
    }
    if (r.kind === "list") return { kind: "list", words: new Set((r.words ?? []).map((w) => (r.caseInsensitive ? w.toLowerCase() : w))), ci: !!r.caseInsensitive };
    if (r.kind === "regex" && r.pattern) {
      const flags = r.caseInsensitive ? "yiu" : "yu";
      sticky(r.pattern, flags);
      return { kind: "regex", re: r.pattern, flags };
    }
  } catch {
    // An invalid pattern never matches, as in the engine.
  }
  return { kind: "never" };
}

const cache = new WeakMap<readonly GrammarRule[], readonly Compiled[]>();
/** Compiled sticky expressions by source and flags (user patterns from the format grammar). */
const stickyCache = new Map<string, RegExp>();
/** The sticky RegExp for a grammar pattern; throws when the pattern is invalid. */
function sticky(source: string, flags: string): RegExp {
  const key = `${flags}/${source}`;
  const hit = stickyCache.get(key);
  if (hit) return hit;
  // A file format's own pattern, e.g. the number rule `\d+` matches "12" in "12;" and rejects "x".
  // https://regex101.com/?regex=%5Cd%2B&flags=y&testString=12%3B
  const re = new RegExp(source, flags);
  stickyCache.set(key, re);
  return re;
}
/** First match of a sticky expression exactly at `pos`. */
function execAt(source: string, flags: string, line: string, pos: number): string | null {
  const re = sticky(source, flags);
  re.lastIndex = pos;
  return re.exec(line)?.[0] ?? null;
}

/** End of block `c` searched from `from`: [end, closed]. */
function blockEnd(c: Compiled, line: string, from: number): readonly [number, boolean] {
  if (c.kind !== "block") return [line.length, true];
  const m = execAt(c.endRe, "y", line, from);
  return m !== null ? [from + m.length, true] : [line.length, false];
}

/** Rule matching at `pos`: [rule index, end, leaves a block open]. */
function matchAt(compiled: readonly Compiled[], line: string, pos: number): readonly [number, number, boolean] | null {
  const wordStart = pos === 0 || !isWord(line[pos - 1]);
  const hits = compiled.map((c): readonly [number, boolean] | null => {
    if (c.kind === "line") return line.startsWith(c.start, pos) ? [line.length, false] : null;
    if (c.kind === "block") {
      if (!line.startsWith(c.start, pos)) return null;
      const [end, closed] = blockEnd(c, line, pos + c.start.length);
      return [end, !closed && !c.single];
    }
    if (c.kind === "list") {
      if (!wordStart || !isWord(line[pos])) return null;
      WORD_RUN.lastIndex = pos;
      const w = WORD_RUN.exec(line)?.[0] ?? "";
      return c.words.has(c.ci ? w.toLowerCase() : w) ? [pos + w.length, false] : null;
    }
    if (c.kind === "regex") {
      const m = execAt(c.re, c.flags, line, pos);
      return m ? [pos + m.length, false] : null;
    }
    return null;
  });
  const ri = hits.findIndex((h) => h !== null);
  return ri < 0 ? null : [ri, hits[ri]![0], hits[ri]![1]];
}

interface LineState {
  readonly tokens: Token[];
  readonly open: number;
}

/** Tokens of one line, starting inside block `open` (-1: none). */
function tokenizeLine(line: string, rules: readonly GrammarRule[], compiled: readonly Compiled[], styles: readonly string[], open: number): LineState {
  const tok = (start: number, end: number, ri: number): Token => ({ start, end, name: rules[ri].name, style: styles[ri] });
  const first = open >= 0 ? blockEnd(compiled[open], line, 0) : null;
  if (first && !first[1]) return { tokens: [tok(0, first[0], open)], open };
  const init = { tokens: first ? [tok(0, first[0], open)] : [], open: -1, pos: first ? first[0] : 0 };
  // Walk UTF-16 positions: each step either claims a token or skips a word or one character.
  const steps = Array.from({ length: line.length });
  const final = steps.reduce<typeof init>((st) => {
    if (st.pos >= line.length) return st;
    const hit = matchAt(compiled, line, st.pos);
    if (hit) return { tokens: [...st.tokens, tok(st.pos, hit[1], hit[0])], open: hit[2] ? hit[0] : st.open, pos: Math.max(hit[1], st.pos + 1) };
    if (isWord(line[st.pos])) {
      WORD_RUN.lastIndex = st.pos;
      return { ...st, pos: st.pos + Math.max(1, WORD_RUN.exec(line)?.[0].length ?? 1) };
    }
    return { ...st, pos: st.pos + 1 };
  }, init);
  return { tokens: final.tokens, open: final.open };
}

/**
 * Splits lines into grammar tokens, the same way the engine does (`grammar.rs`): at each
 * position the first matching rule wins; blocks may continue onto later lines.
 */
export function tokenizeLines(lines: readonly string[], rules: readonly GrammarRule[], independent = false): Token[][] {
  const compiled = cache.get(rules) ?? rules.map(compile);
  cache.set(rules, compiled);
  const styles = rules.map(styleOf);
  return lines.reduce<{ out: Token[][]; open: number }>(
    (acc, line) => {
      const st = tokenizeLine(line, rules, compiled, styles, independent ? -1 : acc.open);
      acc.out.push(st.tokens);
      return { out: acc.out, open: st.open };
    },
    { out: [], open: -1 },
  ).out;
}

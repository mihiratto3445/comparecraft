import { For, Show } from "solid-js";

/** Longest line the character alignment compares exactly; longer lines are paired by position. */
const MAX_ALIGN = 1000;
const HEX_RADIX = 16;
const HEX_WIDTH = 2;

const utf8 = new TextEncoder();
const hexByte = (b: number): string => b.toString(HEX_RADIX).toUpperCase().padStart(HEX_WIDTH, "0");

/** Hex Details: the UTF-8 bytes of the current line on each side, differing positions marked. */
export function HexDetails(props: { left: string | null; right: string | null }) {
  const bytes = (t: string | null) => (t === null ? null : [...utf8.encode(t)]);
  const row = (tag: string, mine: number[] | null, other: number[] | null) => (
    <div class="dline hexd">
      <span class="dl-tag">{tag}</span>
      <span class="tx">
        <Show when={mine} fallback={<span class="muted">(no line)</span>}>
          {(b) => <For each={b()}>{(x, i) => <span classList={{ hl: other !== null && other[i()] !== x }}>{hexByte(x)} </span>}</For>}
        </Show>
      </span>
    </div>
  );
  return (
    <>
      {row("L", bytes(props.left), bytes(props.right))}
      {row("R", bytes(props.right), bytes(props.left))}
    </>
  );
}

/** One column of a character alignment: a character on each side, or a gap (null). */
type Cell = readonly [string | null, string | null];

/** Aligns the characters of two lines (longest common subsequence). */
export function alignChars(a: string, b: string): Cell[] {
  const x = [...a];
  const y = [...b];
  if (x.length > MAX_ALIGN || y.length > MAX_ALIGN) {
    return Array.from({ length: Math.max(x.length, y.length) }, (_, i): Cell => [x[i] ?? null, y[i] ?? null]);
  }
  // lcs[i][j]: common subsequence length of x[i..] and y[j..], filled from the end. Rows and cells are
  // built back to front with push and reversed, keeping the table O(n·m).
  const reversed = x.reduceRight<number[][]>(
    (rows, xc) => {
      const below = rows[rows.length - 1];
      const cells = y.reduceRight<number[]>((acc, yc, j) => {
        const right = acc[acc.length - 1];
        acc.push(xc === yc ? below[j + 1] + 1 : Math.max(below[j], right));
        return acc;
      }, [0]);
      rows.push(cells.reverse());
      return rows;
    },
    [new Array<number>(y.length + 1).fill(0)],
  );
  return trace(x, y, reversed.reverse());
}

/** Walks the alignment table from the start, emitting one cell per step. */
function trace(x: readonly string[], y: readonly string[], lcs: readonly number[][]): Cell[] {
  const steps = Array.from({ length: x.length + y.length });
  return steps.reduce<{ i: number; j: number; out: Cell[] }>((st) => {
    const { i, j, out } = st;
    if (i === x.length && j === y.length) return st;
    const take = (cell: Cell, di: number, dj: number) => {
      out.push(cell);
      return { i: i + di, j: j + dj, out };
    };
    if (i === x.length) return take([null, y[j]], 0, 1);
    if (j === y.length) return take([x[i], null], 1, 0);
    if (x[i] === y[j]) return take([x[i], y[j]], 1, 1);
    return lcs[i + 1][j] >= lcs[i][j + 1] ? take([x[i], null], 1, 0) : take([null, y[j]], 0, 1);
  }, { i: 0, j: 0, out: [] }).out;
}

/** Alignment Details: the two lines character by character, with gaps where one side has none. */
export function AlignDetails(props: { left: string; right: string }) {
  const cells = () => alignChars(props.left, props.right);
  const line = (tag: string, side: 0 | 1) => (
    <div class="dline alignd">
      <span class="dl-tag">{tag}</span>
      <span class="tx">
        <For each={cells()}>
          {(c) => (
            <span classList={{ gap: c[side] === null, hl: c[0] !== c[1] }}>{c[side] ?? " "}</span>
          )}
        </For>
      </span>
    </div>
  );
  return (
    <>
      {line("L", 0)}
      {line("R", 1)}
    </>
  );
}

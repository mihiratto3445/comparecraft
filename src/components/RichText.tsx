import { For, Show } from "solid-js";
import type { JSX } from "solid-js";
import type { Token } from "../grammar";

/** Grammar tokens of `tokens` that overlap [start, end), shifted to start at 0. */
export function clipTokens(tokens: readonly Token[] | undefined, start: number, end: number): Token[] | undefined {
  if (!tokens?.length) return undefined;
  return tokens
    .filter((t) => t.end > start && t.start < end)
    .map((t) => ({ ...t, start: Math.max(t.start, start) - start, end: Math.min(t.end, end) - start }));
}

interface Piece {
  readonly text: string;
  readonly hl: boolean;
  readonly style?: string;
}

/** Splits text at diff highlight and token boundaries. */
function pieces(text: string, spans: readonly [number, number][] | undefined, tokens: readonly Token[] | undefined): Piece[] {
  const edges = [0, text.length, ...(spans ?? []).flat(), ...(tokens ?? []).flatMap((t) => [t.start, t.end])]
    .filter((x) => x >= 0 && x <= text.length);
  const cuts = [...new Set(edges)].sort((a, b) => a - b);
  return cuts.slice(0, -1).map((a, i) => {
    const b = cuts[i + 1];
    return {
      text: text.slice(a, b),
      hl: !!spans?.some(([s, e]) => s <= a && b <= e),
      style: tokens?.find((t) => t.start <= a && b <= t.end)?.style,
    };
  });
}

/** Visible Whitespace marker classes (styles.css draws `·` and `→` over the character). */
const WS_CLASS: Readonly<Record<string, string>> = { " ": "ws-sp", "\t": "ws-tab" };

// One space or tab, kept as its own part: splits "a b\tc" into "a", " ", "b", "\t", "c"; "ab" stays whole.
// https://regex101.com/?regex=(%20%7C%5Ct)&flags=g&testString=a%20b%09c
const WS_SPLIT = /( |\t)/;

/** Text with whitespace marked so CSS can draw markers over it (the text itself is unchanged). */
function withWhitespace(text: string): JSX.Element {
  return (
    <For each={text.split(WS_SPLIT).filter((p) => p !== "")}>
      {(p) => {
        const cls = WS_CLASS[p];
        return cls ? <span class={cls}>{p}</span> : p;
      }}
    </For>
  );
}

/**
 * A line of text with in-line difference highlights (`spans`), syntax colours (`tokens`) and,
 * with `ws`, visible spaces and tabs. Line-end markers are drawn separately (`EolMark`).
 */
export function RichText(props: { text: string; spans?: [number, number][]; cls: string; tokens?: readonly Token[]; ws?: boolean }) {
  const parts = () => pieces(props.text, props.spans, props.tokens);
  // Most lines have nothing to decorate: render them as plain text, which keeps scrolling cheap.
  const plain = () => !props.ws && !props.spans?.length && !props.tokens?.length;
  return (
    <Show when={!plain()} fallback={props.text}>
      <Decorated parts={parts()} cls={props.cls} ws={!!props.ws} />
    </Show>
  );
}

/** The pieces of a decorated line. */
function Decorated(props: { parts: Piece[]; cls: string; ws: boolean }) {
  return (
    <For each={props.parts}>
      {(p) => {
        // Read `ws` inside JSX so toggling Visible Whitespace re-renders the existing pieces.
        const inner = () => (props.ws ? withWhitespace(p.text) : p.text);
        const body = () => (p.style ? <span class={`syn-${p.style}`}>{inner()}</span> : inner());
        return <>{p.hl ? <span class={props.cls}>{body()}</span> : body()}</>;
      }}
    </For>
  );
}

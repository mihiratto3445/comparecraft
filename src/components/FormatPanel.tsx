import { For, Show } from "solid-js";
import { api, type PathInfo, type TextFile } from "../api";
import { isEmbedded } from "../host";
import { fileFormats, grammarItems, type FileFormat } from "../fileFormats";

/** Encodings offered by Session Settings › Format ("" detects the encoding). */
export const ENCODINGS: readonly (readonly [string, string])[] = [
  ["", "Auto-detect"],
  ["UTF-8", "UTF-8"],
  ["UTF-16LE", "UTF-16 LE"],
  ["UTF-16BE", "UTF-16 BE"],
  ["Windows-1252", "Western (Windows-1252)"],
  ["ISO-8859-1", "Western (ISO-8859-1)"],
  ["ISO-8859-15", "Western (ISO-8859-15)"],
  ["Windows-1250", "Central European (Windows-1250)"],
  ["Windows-1251", "Cyrillic (Windows-1251)"],
  ["KOI8-R", "Cyrillic (KOI8-R)"],
  ["Windows-1253", "Greek (Windows-1253)"],
  ["Windows-1254", "Turkish (Windows-1254)"],
  ["Windows-1255", "Hebrew (Windows-1255)"],
  ["Windows-1256", "Arabic (Windows-1256)"],
  ["Shift_JIS", "Japanese (Shift_JIS)"],
  ["EUC-JP", "Japanese (EUC-JP)"],
  ["GBK", "Chinese Simplified (GBK)"],
  ["Big5", "Chinese Traditional (Big5)"],
  ["EUC-KR", "Korean (EUC-KR)"],
];

/** Default tab width when a format gives none. */
const DEFAULT_TAB = 4;

/** Breaks lines longer than `n` characters (Format › Conversion › characters per line). */
export function breakLines(lines: readonly string[], n: number): string[] {
  if (!n) return [...lines];
  return lines.flatMap((l) => (l.length <= n ? [l] : Array.from({ length: Math.ceil(l.length / n) }, (_, i) => l.slice(i * n, (i + 1) * n))));
}

/** Reads a file with the session's encoding, through the format's load conversion when it has one. */
export async function convertOnLoad(path: string, encoding: string, fmt: FileFormat | undefined): Promise<TextFile> {
  const cmd = fmt?.convert?.load?.trim();
  const file = cmd ? await api.loadTextConverted(path, cmd) : await api.loadTextAs(path, encoding);
  const n = fmt?.charsPerLine ?? 0;
  return n > 0 ? { ...file, lines: breakLines(file.lines, n) } : file;
}

// Leading spaces of a line: matches "    " in "    x = 1"; matches "" in "x".
// https://regex101.com/?regex=%5E%20*&testString=%20%20%20%20x%20%3D%201
const LEADING_SPACES = /^ */;
// Trailing spaces and tabs: matches "  " at the end of "x = 1  "; rejects "x = 1".
// https://regex101.com/?regex=%5B%20%5Ct%5D%2B%24&testString=x%20%3D%201%20%20
const TRAILING_WS = /[ \t]+$/;

/** Lines as a format saves them: trailing whitespace trimmed and leading spaces turned into tabs, if set. */
export function saveLines(fmt: FileFormat | undefined, lines: readonly string[]): string[] {
  const tab = fmt?.tabSize || DEFAULT_TAB;
  const trimmed = fmt?.trimTrailing ? lines.map((l) => l.replace(TRAILING_WS, "")) : [...lines];
  if (!fmt?.spacesToTabs) return trimmed;
  return trimmed.map((l) => {
    const lead = LEADING_SPACES.exec(l)?.[0].length ?? 0;
    return "\t".repeat(Math.floor(lead / tab)) + " ".repeat(lead % tab) + l.slice(lead);
  });
}

type SaveRequest = Parameters<typeof api.saveText>[0];

/** Saves text, applying the format's save options and its save conversion command. */
export async function convertOnSave(fmt: FileFormat | undefined, f: SaveRequest): Promise<PathInfo> {
  const lines = saveLines(fmt, f.lines);
  const cmd = fmt?.convert?.save?.trim();
  if (cmd) return api.saveTextConverted({ path: f.path, lines, encoding: f.encoding, bom: f.bom, eol: f.eol, finalNewline: f.finalNewline, command: cmd });
  return api.saveText({ ...f, lines });
}

/**
 * Session Settings › Format and Importance for Text Compare: the file format, each side's
 * encoding, and which grammar items of the format are important.
 */
export function FormatPanel(props: {
  formatName: string;
  format: FileFormat | undefined;
  onFormat: (name: string) => void;
  encodings: [string, string];
  onEncodings: (enc: [string, string]) => void;
  unimportant: readonly string[];
  onUnimportant: (items: string[]) => void;
}) {
  const textFormats = () => fileFormats().filter((f) => f.kind === "text");
  const items = () => grammarItems(props.format);
  const setEnc = (side: 0 | 1, v: string) => props.onEncodings(side === 0 ? [v, props.encodings[1]] : [props.encodings[0], v]);
  const toggle = (item: string, important: boolean) =>
    props.onUnimportant(important ? props.unimportant.filter((x) => x !== item) : [...props.unimportant, item]);
  return (
    <div class="panel rules format-panel">
      <label>
        Format:{" "}
        <select value={props.formatName} onChange={(e) => props.onFormat(e.currentTarget.value)}>
          <option value="">Auto ({props.format?.name ?? "none"})</option>
          <For each={textFormats()}>{(f) => <option value={f.name}>{f.name}</option>}</For>
        </select>
      </label>
      <For each={isEmbedded() ? [] : ([0, 1] as const)}>
        {(side) => (
          <label>
            {side === 0 ? "Left" : "Right"} encoding:{" "}
            <select value={props.encodings[side]} onChange={(e) => setEnc(side, e.currentTarget.value)}>
              <For each={ENCODINGS}>{([v, label]) => <option value={v}>{label}</option>}</For>
            </select>
          </label>
        )}
      </For>
      <strong>Importance:</strong>
      <Show when={items().length} fallback={<span class="muted">The format has no grammar items.</span>}>
        <For each={items()}>
          {(item) => (
            <label title={`Differences in ${item.toLowerCase()} are important when checked`}>
              <input type="checkbox" checked={!props.unimportant.includes(item)} onChange={(e) => toggle(item, e.currentTarget.checked)} /> {item}
            </label>
          )}
        </For>
      </Show>
      <Show when={props.format}>
        {(f) => (
          <span class="muted small">
            Tab stop {f().tabSize || DEFAULT_TAB}
            {f().insertSpaces ? ", insert spaces" : ""}
            {f().linesIndependent ? ", lines are independent" : ""}
            {f().columnBased ? ", column-based" : ""}
            {f().convert?.load ? ", converted on load" : ""} · edit in Tools › File Formats
          </span>
        )}
      </Show>
    </div>
  );
}

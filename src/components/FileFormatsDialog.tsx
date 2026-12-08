import { createSignal, For, Show, type JSX } from "solid-js";
import type { GrammarRule } from "../api";
import { BUILTIN_FORMATS, fileFormats, grammarItems, type FileFormat } from "../fileFormats";
import { setSetting } from "../settings";
import { Modal } from "./common";

type Page = "general" | "grammar" | "importance" | "misc" | "conversion" | "external";

const PAGES: readonly (readonly [Page, string])[] = [
  ["general", "General"],
  ["grammar", "Grammar"],
  ["importance", "Importance"],
  ["misc", "Misc"],
  ["conversion", "Conversion"],
  ["external", "External"],
];
/** Pages shown for each kind of format. */
const KIND_PAGES: Record<FileFormat["kind"], readonly Page[]> = {
  text: ["general", "grammar", "importance", "misc", "conversion"],
  table: ["general"],
  picture: ["general"],
  hex: ["general"],
  external: ["general", "external"],
};
const KIND_LABEL: Record<FileFormat["kind"], string> = {
  text: "Text Compare",
  table: "Table Compare",
  picture: "Picture Compare",
  hex: "Hex Compare",
  external: "External program",
};
const RULE_KINDS: readonly GrammarRule["kind"][] = ["line", "block", "list", "regex"];
const STYLES: readonly NonNullable<GrammarRule["style"]>[] = ["comment", "string", "keyword", "number", "tag", "other"];
const WEIGHTS: readonly NonNullable<GrammarRule["weight"]>[] = ["normal", "low", "high"];
const DEFAULT_TAB = 4;
const MAX_TAB = 16;

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Moves item `i` of a list by `d` places. */
function moved<T>(list: readonly T[], i: number, d: number): T[] {
  const j = i + d;
  if (j < 0 || j >= list.length) return [...list];
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Tools › File Formats: the ordered list of formats, each with its masks, grammar and options. */
export function FileFormatsDialog(props: { onClose: () => void }) {
  const [list, setList] = createSignal<FileFormat[]>(clone(fileFormats()));
  const [sel, setSel] = createSignal(0);
  const [page, setPage] = createSignal<Page>("general");
  const cur = () => list()[sel()];
  const update = (patch: Partial<FileFormat>) => setList(list().map((f, i) => (i === sel() ? { ...f, ...patch } : f)));
  const setRule = (ri: number, patch: Partial<GrammarRule>) => update({ grammar: (cur()?.grammar ?? []).map((r, i) => (i === ri ? { ...r, ...patch } : r)) });
  const add = (kind: FileFormat["kind"]) => {
    const f: FileFormat = { name: `New ${KIND_LABEL[kind]} format`, kind, masks: "*.new", grammar: [], unimportant: [] };
    setList([...list().slice(0, sel() + 1), f, ...list().slice(sel() + 1)]);
    setSel(sel() + 1);
    setPage("general");
  };
  const remove = () => {
    setList(list().filter((_, i) => i !== sel()));
    setSel(Math.max(0, Math.min(sel(), list().length - 1)));
  };
  const move = (d: number) => {
    setList(moved(list(), sel(), d));
    setSel(Math.max(0, Math.min(list().length - 1, sel() + d)));
  };
  const save = () => {
    const isBuiltin = JSON.stringify(list()) === JSON.stringify(BUILTIN_FORMATS);
    setSetting("fileFormats", isBuiltin ? null : list());
    props.onClose();
  };
  const field = (label: string, input: JSX.Element) => (
    <label class="opt-row">
      <span class="opt-label">{label}</span>
      {input}
    </label>
  );
  const text = (label: string, value: string | undefined, set: (v: string) => void, placeholder = "") =>
    field(label, <input value={value ?? ""} placeholder={placeholder} spellcheck={false} onInput={(e) => set(e.currentTarget.value)} />);
  const check = (label: string, value: boolean | undefined, set: (v: boolean) => void, title = "") => (
    <label class="opt-check" title={title}>
      <input type="checkbox" checked={!!value} onChange={(e) => set(e.currentTarget.checked)} /> {label}
    </label>
  );

  const pages: Record<Page, () => JSX.Element> = {
    general: () => (
      <>
        {text("Name:", cur()?.name, (v) => update({ name: v }))}
        {field(
          "Type:",
          <select value={cur()?.kind} onChange={(e) => update({ kind: e.currentTarget.value as FileFormat["kind"] })}>
            <For each={Object.keys(KIND_LABEL) as FileFormat["kind"][]}>{(k) => <option value={k}>{KIND_LABEL[k]}</option>}</For>
          </select>,
        )}
        {text("Masks:", cur()?.masks, (v) => update({ masks: v }), "*.ext;*.ext2")}
        <p class="muted small">Formats are checked from the top; the first whose mask matches the file name is used.</p>
      </>
    ),
    grammar: () => (
      <>
        <table class="opt-table grammar-table">
          <thead>
            <tr><th>Item</th><th>Kind</th><th>Start / pattern / words</th><th>End</th><th>Escape</th><th>One line</th><th>Weight</th><th>Colour</th><th /></tr>
          </thead>
          <tbody>
            <For each={cur()?.grammar ?? []}>
              {(r, i) => (
                <tr>
                  <td><input value={r.name} onInput={(e) => setRule(i(), { name: e.currentTarget.value })} /></td>
                  <td>
                    <select value={r.kind} onChange={(e) => setRule(i(), { kind: e.currentTarget.value as GrammarRule["kind"] })}>
                      <For each={RULE_KINDS}>{(k) => <option value={k}>{k}</option>}</For>
                    </select>
                  </td>
                  <td>
                    <Show when={r.kind === "list"} fallback={
                      <input
                        value={(r.kind === "regex" ? r.pattern : r.start) ?? ""}
                        spellcheck={false}
                        onInput={(e) => setRule(i(), r.kind === "regex" ? { pattern: e.currentTarget.value } : { start: e.currentTarget.value })}
                      />
                    }>
                      <input value={(r.words ?? []).join(" ")} spellcheck={false} onInput={(e) => setRule(i(), { words: e.currentTarget.value.split(" ").filter(Boolean) })} />
                    </Show>
                  </td>
                  <td><input class="short" disabled={r.kind !== "block"} value={r.end ?? ""} onInput={(e) => setRule(i(), { end: e.currentTarget.value })} /></td>
                  <td><input class="tiny" disabled={r.kind !== "block"} value={r.escape ?? ""} onInput={(e) => setRule(i(), { escape: e.currentTarget.value })} /></td>
                  <td><input type="checkbox" disabled={r.kind !== "block"} checked={!!r.singleLine} onChange={(e) => setRule(i(), { singleLine: e.currentTarget.checked })} /></td>
                  <td>
                    <select value={r.weight ?? "normal"} onChange={(e) => setRule(i(), { weight: e.currentTarget.value as GrammarRule["weight"] })}>
                      <For each={WEIGHTS}>{(w) => <option value={w}>{w}</option>}</For>
                    </select>
                  </td>
                  <td>
                    <select value={r.style ?? "other"} onChange={(e) => setRule(i(), { style: e.currentTarget.value as GrammarRule["style"] })}>
                      <For each={STYLES}>{(st) => <option value={st}>{st}</option>}</For>
                    </select>
                  </td>
                  <td class="nowrap">
                    <button class="icon-btn" title="Move up" onClick={() => update({ grammar: moved(cur()?.grammar ?? [], i(), -1) })}>▲</button>
                    <button class="icon-btn" title="Move down" onClick={() => update({ grammar: moved(cur()?.grammar ?? [], i(), 1) })}>▼</button>
                    <button class="icon-btn" title="Remove rule" onClick={() => update({ grammar: (cur()?.grammar ?? []).filter((_, j) => j !== i()) })}>✕</button>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <button onClick={() => update({ grammar: [...(cur()?.grammar ?? []), { name: "Comments", kind: "line", start: "#", style: "comment" }] })}>Add Rule</button>
        <p class="muted small">
          line: from Start to the end of the line · block: from Start to End (may span lines) · list: whole words · regex: a regular expression.
          The first rule that matches at a position wins. Weight "low" lines (for example lone braces) count less when aligning lines.
        </p>
      </>
    ),
    importance: () => (
      <>
        <p class="muted">Grammar items checked here are unimportant by default in comparisons of this format.</p>
        <Show when={grammarItems(cur()).length} fallback={<span class="muted">Define grammar items on the Grammar page first.</span>}>
          <For each={grammarItems(cur())}>
            {(item) =>
              check(item, (cur()?.unimportant ?? []).includes(item), (on) =>
                update({ unimportant: on ? [...(cur()?.unimportant ?? []), item] : (cur()?.unimportant ?? []).filter((x) => x !== item) }),
              )
            }
          </For>
        </Show>
      </>
    ),
    misc: () => (
      <>
        {field(
          "Tab stop:",
          <input type="number" class="num" min={1} max={MAX_TAB} value={cur()?.tabSize || DEFAULT_TAB} onChange={(e) => update({ tabSize: Math.max(1, Math.min(MAX_TAB, Number(e.currentTarget.value) || DEFAULT_TAB)) })} />,
        )}
        {check("Insert spaces instead of tabs", cur()?.insertSpaces, (v) => update({ insertSpaces: v }))}
        {check("Lines are independent", cur()?.linesIndependent, (v) => update({ linesIndependent: v }), "Comments and strings never continue onto the next line")}
        {check("Column-based data", cur()?.columnBased, (v) => update({ columnBased: v }), "In-line differences are compared character by character, for fixed-width columns")}
      </>
    ),
    conversion: () => (
      <>
        {text("Load command:", cur()?.convert?.load, (v) => update({ convert: { ...cur()?.convert, load: v } }), "tool %s > %t   (%s original, %t text)")}
        {text("Save command:", cur()?.convert?.save, (v) => update({ convert: { ...cur()?.convert, save: v } }), "optional: tool %s %t   (%s text, %t original)")}
        {check("Disable editing", cur()?.convert?.disableEditing, (v) => update({ convert: { ...cur()?.convert, disableEditing: v } }))}
        {field(
          "Characters per line:",
          <input type="number" class="num" min={0} value={cur()?.charsPerLine ?? 0} onChange={(e) => update({ charsPerLine: Math.max(0, Number(e.currentTarget.value) || 0) })} />,
        )}
        {check("Trim trailing whitespace on save", cur()?.trimTrailing, (v) => update({ trimTrailing: v }))}
        {check("Convert leading spaces to tabs on save", cur()?.spacesToTabs, (v) => update({ spacesToTabs: v }))}
      </>
    ),
    external: () => (
      <>
        {text("Quick compare:", cur()?.external?.quick, (v) => update({ external: { ...cur()?.external, quick: v } }), "tool %1 %2   (exit code 0 = same)")}
        {text("Compare:", cur()?.external?.compare, (v) => update({ external: { ...cur()?.external, compare: v } }), "tool %1 %2")}
        {text("Merge:", cur()?.external?.merge, (v) => update({ external: { ...cur()?.external, merge: v } }), "tool %1 %2 %3 %4   (left right base output)")}
        <p class="muted small">Files matching an external format open in this program instead of a CompareCraft view.</p>
      </>
    ),
  };

  return (
    <Modal title="File Formats" onClose={props.onClose} wide>
      <div class="formats-dialog">
        <div class="formats-list">
          <select size={14} value={String(sel())} onChange={(e) => setSel(Number(e.currentTarget.value))}>
            <For each={list()}>{(f, i) => <option value={String(i())}>{f.name} ({f.kind})</option>}</For>
          </select>
          <div class="formats-buttons">
            <button onClick={() => add("text")}>New Text…</button>
            <button onClick={() => add("external")}>New External…</button>
            <button disabled={!cur()} onClick={() => (setList([...list().slice(0, sel() + 1), { ...clone(cur()!), name: `${cur()!.name} (copy)` }, ...list().slice(sel() + 1)]), setSel(sel() + 1))}>Copy</button>
            <button disabled={!cur()} onClick={remove}>Delete</button>
            <button disabled={sel() <= 0} onClick={() => move(-1)}>Move Up</button>
            <button disabled={sel() >= list().length - 1} onClick={() => move(1)}>Move Down</button>
            <button onClick={() => (setList(clone(BUILTIN_FORMATS)), setSel(0))}>Restore Defaults</button>
          </div>
        </div>
        <Show when={cur()} fallback={<p class="muted">No formats. Restore the defaults or add one.</p>}>
          {(f) => (
            <div class="formats-editor">
              <div class="seg tabs">
                <For each={PAGES.filter(([p]) => KIND_PAGES[f().kind].includes(p))}>
                  {([p, label]) => <button class="tb-btn" classList={{ active: page() === p }} onClick={() => setPage(p)}>{label}</button>}
                </For>
              </div>
              {/* Keyed on the page so switching pages renders the new one. */}
              <div class="formats-page">
                <For each={[KIND_PAGES[f().kind].includes(page()) ? page() : "general"]}>{(p) => pages[p]()}</For>
              </div>
            </div>
          )}
        </Show>
      </div>
      <div class="modal-foot">
        <span class="spacer" />
        <button class="primary" onClick={save}>OK</button>
        <button onClick={props.onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

import { ask, save as saveDialog } from "../host";
import { createEffect, createSignal, onMount, Show } from "solid-js";
import { errText, type TextFile } from "../api";
import { Btn, PathBar } from "../components/common";
import { displayKeys, registerCommands } from "../commands";
import { settings } from "../settings";
import { persistSession, updateTab, type Tab } from "../store";
import FindBar, { searchPattern } from "../components/FindBar";
import { convertOnLoad, convertOnSave } from "../components/FormatPanel";
import { textFormatFor } from "../fileFormats";

/** Single-file text editor ("Text Edit" view). */
export default function TextEdit(props: { tab: Tab; active: boolean }) {
  const tab = () => props.tab;
  const [meta, setMeta] = createSignal<TextFile | null>(null);
  const [text, setText] = createSignal("");
  const [dirty, setDirty] = createSignal(false);
  const [message, setMessage] = createSignal("");
  const [pos, setPos] = createSignal({ line: 1, col: 1 });
  const [findOpen, setFindOpen] = createSignal(false);
  const [replaceOpen, setReplaceOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findCase, setFindCase] = createSignal(false);
  const [findRegex, setFindRegex] = createSignal(false);
  const [replaceText, setReplaceText] = createSignal("");
  const format = () => textFormatFor([tab().paths[0] ?? ""]);
  let area!: HTMLTextAreaElement;
  const wordWrap = () => (tab().options.wordWrap as boolean | undefined) ?? settings.textWordWrap;
  const toggleWordWrap = () => updateTab(tab().id, { options: { ...tab().options, wordWrap: !wordWrap() } });

  async function load(path: string) {
    if (!path) return;
    try {
      const f = await convertOnLoad(path, "", textFormatFor([path]));
      setMeta(f);
      setText(f.lines.join("\n"));
      setDirty(false);
      setMessage(`${f.encoding}${f.bom ? " BOM" : ""} · ${f.eol} · ${f.lines.length} lines`);
    } catch (e) {
      setMeta(null);
      setText("");
      setMessage(errText(e));
    }
  }

  async function commitPath(p: string) {
    if (dirty() && !(await ask("Discard unsaved changes?", { kind: "warning" }))) return;
    updateTab(tab().id, { paths: [p] });
    await load(p);
    void persistSession(tab());
  }

  async function saveTo(path: string) {
    const m = meta();
    try {
      await convertOnSave(format(), {
        path,
        lines: text().split("\n"),
        encoding: m?.encoding ?? "UTF-8",
        bom: m?.bom ?? false,
        eol: m?.eol === "Mixed" || !m ? "LF" : m.eol,
        finalNewline: m?.finalNewline ?? true,
        backup: settings.backupOnSave && !tab().noBackups,
        backupKind: settings.backupKind,
        backupDir: settings.backupDir || null,
      });
      setDirty(false);
      setMessage(`Saved ${path}`);
      if (path !== tab().paths[0]) updateTab(tab().id, { paths: [path] });
    } catch (e) {
      setMessage(`Save failed: ${errText(e)}`);
    }
  }
  const save = () => (tab().paths[0] ? saveTo(tab().paths[0]) : saveAs());
  async function saveAs() {
    const p = await saveDialog({ defaultPath: tab().paths[0] || undefined });
    if (p) await saveTo(p);
  }
  async function reload() {
    if (dirty() && !(await ask("Discard unsaved changes and reload?", { kind: "warning" }))) return;
    await load(tab().paths[0] ?? "");
  }
  const updatePos = () => {
    const before = area.value.slice(0, area.selectionStart);
    const line = before.split("\n").length;
    setPos({ line, col: before.length - before.lastIndexOf("\n") });
  };

  /** The find text as a global expression, or null (with a message when it is invalid). */
  function pattern(): RegExp | null {
    const pat = searchPattern(findQuery(), findCase(), findRegex());
    if (typeof pat === "string") {
      setMessage(pat);
      return null;
    }
    return findQuery() ? pat : null;
  }
  /** Selects the next (or previous) match after the caret, wrapping around. */
  function find(dir: 1 | -1): boolean {
    const pat = pattern();
    if (!pat) {
      setFindOpen(true);
      return false;
    }
    const t = area.value;
    const matches = [...t.matchAll(pat)].filter((m) => m[0].length > 0);
    if (!matches.length) {
      setMessage(`“${findQuery()}” not found.`);
      return false;
    }
    const caret = dir === 1 ? area.selectionEnd : area.selectionStart;
    const after = matches.find((m) => (m.index ?? 0) >= caret);
    const before = [...matches].reverse().find((m) => (m.index ?? 0) + m[0].length <= caret);
    const wrapTo = dir === 1 ? matches[0] : matches[matches.length - 1];
    const hit = (dir === 1 ? after : before) ?? wrapTo;
    area.focus();
    area.setSelectionRange(hit.index ?? 0, (hit.index ?? 0) + hit[0].length);
    updatePos();
    setMessage("");
    return true;
  }
  const replaceWith = () => (findRegex() ? replaceText() : replaceText().replaceAll("$", "$$$$"));
  /** Replaces the selected match, then selects the next one. */
  function replaceOne() {
    const pat = pattern();
    if (!pat) return;
    const [a, b] = [area.selectionStart, area.selectionEnd];
    const selected = area.value.slice(a, b);
    // The find pattern anchored to the whole selection: for "colou?r" it matches "color" and rejects "colors".
    // https://regex101.com/?regex=%5E(%3F%3Acolou%3Fr)%24&testString=color
    const whole = new RegExp(`^(?:${pat.source})$`, pat.flags.replace("g", ""));
    if (b > a && whole.test(selected)) {
      const next = selected.replace(whole, replaceWith());
      area.setRangeText(next, a, b, "end");
      setText(area.value);
      setDirty(true);
    }
    find(1);
  }
  function replaceAll() {
    const pat = pattern();
    if (!pat) return;
    const count = area.value.match(pat)?.length ?? 0;
    if (!count) return setMessage(`“${findQuery()}” not found.`);
    setText(area.value.replace(pat, replaceWith()));
    setDirty(true);
    setMessage(`Replaced ${count} match${count === 1 ? "" : "es"}.`);
  }

  onMount(() => void load(tab().paths[0] ?? ""));
  createEffect(() => updateTab(tab().id, { dirty: dirty() }));

  registerCommands(tab().id, [
    { id: "save", menu: "File", group: "save", label: "Save", keys: "Ctrl+S", inInputs: true, run: save },
    { id: "save-as", menu: "File", group: "save", label: "Save As…", keys: "Shift+Ctrl+S", inInputs: true, run: saveAs },
    { id: "reload", menu: "File", group: "save", label: "Reload", keys: "F5", run: reload },
    { id: "word-wrap", menu: "View", group: "wrap", label: "Word Wrap", keys: "Alt+Z", inInputs: true, checked: wordWrap, run: toggleWordWrap },
    { id: "find", menu: "Search", group: "find", label: "Find…", keys: "Ctrl+F", inInputs: true, run: () => setFindOpen(true) },
    { id: "replace", menu: "Search", group: "find", label: "Replace…", keys: "Ctrl+H", inInputs: true, run: () => (setFindOpen(true), setReplaceOpen(true)) },
    { id: "find-next", menu: "Search", group: "find", label: "Find Next", keys: "F3", inInputs: true, run: () => find(1) },
    { id: "find-prev", menu: "Search", group: "find", label: "Find Previous", keys: "Shift+F3", inInputs: true, run: () => find(-1) },
  ]);

  return (
    <div class="view">
      <div class="toolbar">
        <Btn icon="save" title="Save" kbd="Ctrl+S" onClick={save} disabled={!dirty()}>Save</Btn>
        <Btn icon="saveAs" title="Save As" onClick={saveAs}>Save As…</Btn>
        <Btn icon="refresh" title="Reload from disk" kbd="F5" onClick={reload}>Reload</Btn>
        <Btn icon="wrap" title="Wrap long lines" kbd={displayKeys("Alt+Z")} active={wordWrap()} onClick={toggleWordWrap}>Wrap</Btn>
      </div>
      <Show when={findOpen()}>
        <FindBar
          query={findQuery()}
          onQuery={setFindQuery}
          matchCase={findCase()}
          onMatchCase={setFindCase}
          regex={findRegex()}
          onRegex={setFindRegex}
          onFind={(d) => void find(d)}
          onClose={() => (setFindOpen(false), setReplaceOpen(false))}
          replace={replaceOpen() ? { value: replaceText(), onValue: setReplaceText, onReplace: replaceOne, onReplaceAll: replaceAll } : undefined}
        />
      </Show>
      <div class="paths">
        <PathBar value={tab().paths[0] ?? ""} onCommit={commitPath} dirty={dirty()} />
      </div>
      <textarea
        ref={area}
        class="text-edit"
        classList={{ wrapped: wordWrap() }}
        wrap={wordWrap() ? "soft" : "off"}
        spellcheck={false}
        value={text()}
        style={{ "tab-size": settings.tabSize }}
        onInput={(e) => {
          setText(e.currentTarget.value);
          setDirty(true);
          updatePos();
        }}
        onKeyUp={updatePos}
        onClick={updatePos}
      />
      <div class="statusbar">
        <span>{`Ln ${pos().line}, Col ${pos().col}`}</span>
        <Show when={message()}>
          <span class="muted">{message()}</span>
        </Show>
      </div>
    </div>
  );
}

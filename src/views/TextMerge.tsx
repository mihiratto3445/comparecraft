import { ask, emit, isEmbedded, listen, save as saveDialog } from "../host";
import { settings } from "../settings";
import { batch, createEffect, createMemo, createSignal, Index, on, onCleanup, onMount, Show } from "solid-js";
import { api, errText, strictRules, type Chunk, type MergeResult, type Rules, type TextFile } from "../api";
import { Btn, editorRowHeight, Modal, PathBar, usePaneFocus, useViewport, WrappedText } from "../components/common";
import { fixedLayout, layoutRange, PROBE, rowLayout, useWrapMetrics, wrapper } from "../wrap";
import { displayKeys, registerCommands } from "../commands";
import { showContextMenu } from "../components/ContextMenu";
import { persistSession, updateTab, type Tab } from "../store";
import { unwrap } from "solid-js/store";
import { mergeInfo } from "../components/InfoDialog";
import { sessionCommands, stepDiffFile } from "./sessionMenu";
import FindBar, { searchPattern } from "../components/FindBar";
import { dropTarget, sideDrop } from "../fileDrop";

type Choice = "base" | "left" | "right" | "lr" | "rl" | { custom: string[] } | null;
/** View › Show…: which sections the merge shows. */
type MergeFilter = "all" | "changes" | "conflicts" | "left" | "right" | "mergeable" | "unchanged";
/** Section kinds each display filter shows. */
const FILTER_KINDS: Record<MergeFilter, readonly Chunk["kind"][]> = {
  all: ["stable", "left", "right", "both", "conflict"],
  changes: ["left", "right", "both", "conflict"],
  conflicts: ["conflict"],
  left: ["left", "both"],
  right: ["right", "both"],
  mergeable: ["left", "right", "both"],
  unchanged: ["stable"],
};
const FILTER_LABEL: Record<MergeFilter, string> = {
  all: "Show All",
  changes: "Show Changes",
  conflicts: "Show Conflicts",
  left: "Show Left Changes",
  right: "Show Right Changes",
  mergeable: "Show Mergeable",
  unchanged: "Show Unchanged",
};

const LABELS = ["Left", "Right", "Center (base)", "Output"];
/** Input panes left to right, by path index (left, base, right), with and without the center pane. */
const PANES: readonly number[] = [0, 2, 1];
const PANES_NO_CENTER: readonly number[] = [0, 1];
/** A found row is scrolled to a third of the way down the pane. */
const SCROLL_MARGIN = 3;

function defaultChoice(c: Chunk): Choice {
  switch (c.kind) {
    case "stable":
      return "base";
    case "left":
    case "both":
      return "left";
    case "right":
      return "right";
    default:
      return null;
  }
}

function chunkOutput(c: Chunk, ch: Choice | undefined): string[] | null {
  if (ch === undefined) ch = defaultChoice(c);
  if (ch === null) return null;
  if (typeof ch === "object") return ch.custom;
  return { base: c.base, left: c.left, right: c.right, lr: [...c.left, ...c.right], rl: [...c.right, ...c.left] }[ch];
}

/** Section context menu, following the reference merge "Edit" popup. */
const MERGE_MENU = ["take-left", "take-base", "take-right", "take-lr", "take-rl", "-", "edit", "unresolve", "-", "next-conflict", "prev-conflict", "-", "save"];

export default function TextMerge(props: { tab: Tab; active: boolean }) {
  const tab = () => props.tab;
  // paths: [left, right, center, output]
  const [files, setFiles] = createSignal<(TextFile | null)[]>([null, null, null]);
  const [errors, setErrors] = createSignal<string[]>(["", "", ""]);
  const [merge, setMerge] = createSignal<MergeResult | null>(null);
  const [choices, setChoices] = createSignal<Choice[]>([]);
  /** Favor Left/Right Changes: unresolved conflicts take this side's lines. */
  const [favor, setFavor] = createSignal<"left" | "right" | null>(props.tab.favor ?? null);
  /** The choice in effect for a section: the user's own, else the favored side for a conflict. */
  const choiceAt = (ci: number): Choice => choices()[ci] ?? (merge()?.chunks[ci].kind === "conflict" ? favor() : null);
  const toggleFavor = (side: "left" | "right") => {
    setFavor(favor() === side ? null : side);
    setDirty(true);
  };
  const [sel, setSel] = createSignal(-1);
  const [rules, setRules] = createSignal<Rules>(strictRules());
  const [message, setMessage] = createSignal("");
  const [dirty, setDirty] = createSignal(false);
  const [editChunk, setEditChunk] = createSignal<number | null>(null);

  createEffect(() => updateTab(tab().id, { dirty: dirty() }));

  let top!: HTMLDivElement;
  let bottom!: HTMLDivElement;
  let rulerTop!: HTMLDivElement;
  let rulerBot!: HTMLDivElement;
  const vpTop = useViewport(() => top);
  const vpBot = useViewport(() => bottom);
  const paneFocus = usePaneFocus<"top" | "bottom">("top");
  const wordWrap = () => (tab().options.wordWrap as boolean | undefined) ?? settings.textWordWrap;
  const toggleWordWrap = () => updateTab(tab().id, { options: { ...tab().options, wordWrap: !wordWrap() } });
  /** View > Ignore Same Changes: a change made identically on both sides shows as unchanged. */
  const ignoreSame = () => (tab().options.ignoreSameChanges as boolean | undefined) ?? false;
  const toggleIgnoreSame = () => updateTab(tab().id, { options: { ...tab().options, ignoreSameChanges: !ignoreSame() } });
  /** A section's kind as displayed and navigated, after Ignore Same Changes. */
  const shownKind = (c: Chunk) => (ignoreSame() && c.kind === "both" ? "stable" : c.kind);
  const opt = <T,>(key: string, fallback: T) => (tab().options[key] as T | undefined) ?? fallback;
  const setOpt = (key: string, v: unknown) => updateTab(tab().id, { options: { ...tab().options, [key]: v } });
  /** View › Show… display filter and Show Context. */
  const mergeFilter = () => opt<MergeFilter>("mergeFilter", "all");
  const showContext = () => opt("mergeContext", false);
  /** View › Hide Center Pane and Detached Output Pane. */
  const hideCenter = () => opt("hideCenter", false);
  const detached = () => opt("detachedOutput", false);
  const [findOpen, setFindOpen] = createSignal(false);
  const [replaceOpen, setReplaceOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findCase, setFindCase] = createSignal(false);
  const [findRegex, setFindRegex] = createSignal(false);
  const [replaceText, setReplaceText] = createSignal("");
  /** Output row of the last find match. */
  const [findRow, setFindRow] = createSignal(-1);
  const wrapOf = (m: ReturnType<typeof useWrapMetrics>) =>
    createMemo(() => wrapper(wordWrap() && m.cols() ? { cols: m.cols(), tabSize: settings.tabSize, font: m.font(), charW: m.charW() } : null));
  const metrics = [useWrapMetrics(() => rulerTop), useWrapMetrics(() => rulerBot)];
  const [wrapTop, wrapBot] = metrics.map(wrapOf);
  createEffect(on(wordWrap, (on) => on && metrics.forEach((m) => m.refresh()), { defer: true }));

  const path = (i: number) => tab().paths[i] ?? "";
  const outputPath = () => tab().output ?? path(3);

  // Embedded hosts hand over read-only side text (for example Git index stages) by value. Unwrapped
  // from the store so the lines can be posted to the host (store proxies cannot be cloned).
  const content = unwrap(tab().options.content) as (string[] | null)[] | undefined;
  // The result file as the embedding host sees it; loading it also lets the host guard against
  // edits made elsewhere before the output is written.
  const [outFile, setOutFile] = createSignal<TextFile | null>(null);

  async function loadAll() {
    const fs: (TextFile | null)[] = [];
    const errs: string[] = [];
    if (isEmbedded() && outputPath()) {
      try {
        setOutFile(await api.loadText(outputPath()));
      } catch (e) {
        setOutFile(null);
        setMessage(`Cannot read the result file: ${errText(e)}`);
      }
    }
    for (let i = 0; i < 3; i++) {
      if (!path(i) && content?.[i]) {
        fs.push({ path: "", lines: content[i]!, encoding: "UTF-8", bom: false, eol: "LF", finalNewline: true, size: 0, modified: null, binary: false, readOnly: true });
        errs.push("");
        continue;
      }
      if (!path(i)) {
        fs.push(null);
        errs.push("");
        continue;
      }
      try {
        fs.push(await api.loadText(path(i)));
        errs.push("");
      } catch (e) {
        fs.push(null);
        errs.push(errText(e));
      }
    }
    setFiles(fs);
    setErrors(errs);
    await recompute();
  }

  async function recompute() {
    const [l, r, c] = files();
    try {
      const m = await api.mergeTexts(c?.lines ?? [], l?.lines ?? [], r?.lines ?? [], rules());
      batch(() => {
        setChoices(m.chunks.map(defaultChoice));
        setMerge(m);
        setSel(-1);
        setDirty(false);
      });
    } catch (e) {
      setMessage(errText(e));
    }
  }

  onMount(async () => {
    await loadAll();
    if (path(0) || path(1)) void persistSession(tab());
  });

  if (isEmbedded()) {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<string>("file-changed", (e) => {
      if (e.payload === outputPath()) setMessage("The result file changed outside this merge. Refresh (F5) before saving.");
    }).then((u) => (disposed ? u() : (unlisten = u)));
    onCleanup(() => {
      disposed = true;
      unlisten?.();
    });
    // Mirrors the merge for reload restore. Unsaved merged text travels with it so the host can
    // offer it back instead of losing resolution work when the panel closes.
    createEffect(() => {
      const d = dirty();
      emit("text-state", {
        kind: "merge",
        paths: [0, 1, 2].map(path).concat(outputPath()),
        titles: [...tab().titles],
        readOnly: [...tab().readOnly],
        options: { ...tab().options, content: [0, 1, 2].map((i) => (path(i) ? null : files()[i]?.lines ?? null)) },
        dirty: [d, false],
        output: d ? outRows().map((r) => r.text) : null,
      });
    });
  }

  /** Rows of the three input panes after the display filter (with context rows around shown sections). */
  const topRows = createMemo(() => {
    const m = merge();
    const kinds = FILTER_KINDS[mergeFilter()];
    const ctx = showContext() && mergeFilter() !== "all" && mergeFilter() !== "unchanged" ? settings.contextLines : 0;
    const chunks = m?.chunks ?? [];
    const shown = chunks.map((c) => kinds.includes(shownKind(c)));
    return chunks.flatMap((c, ci) => {
      const n = Math.max(c.left.length, c.base.length, c.right.length, c.kind === "stable" ? 0 : 1);
      const all = Array.from({ length: n }, (_, j) => ({ ci, j }));
      if (shown[ci]) return all;
      if (!ctx || shownKind(c) !== "stable") return [];
      // Context: the stable lines next to a shown section.
      return all.filter(({ j }) => (shown[ci - 1] && j < ctx) || (shown[ci + 1] && j >= n - ctx));
    });
  });
  const chunkTopStart = createMemo(() => {
    const starts: number[] = [];
    topRows().forEach((r, i) => {
      if (starts[r.ci] === undefined) starts[r.ci] = i;
    });
    return starts;
  });

  const outRows = createMemo(() => {
    const m = merge();
    const out: { ci: number; text: string; marker?: boolean; conflict?: boolean }[] = [];
    m?.chunks.forEach((c, ci) => {
      const res = chunkOutput(c, choiceAt(ci));
      if (res === null) {
        out.push({ ci, text: "<<<<<<< left", marker: true, conflict: true });
        c.left.forEach((t) => out.push({ ci, text: t, conflict: true }));
        out.push({ ci, text: "=======", marker: true, conflict: true });
        c.right.forEach((t) => out.push({ ci, text: t, conflict: true }));
        out.push({ ci, text: ">>>>>>> right", marker: true, conflict: true });
      } else res.forEach((t) => out.push({ ci, text: t }));
    });
    return out;
  });
  const chunkOutStart = createMemo(() => {
    const starts: number[] = [];
    outRows().forEach((r, i) => {
      if (starts[r.ci] === undefined) starts[r.ci] = i;
    });
    return starts;
  });

  /** Each three-way row is as tall as its longest wrapped cell. */
  const topLayout = createMemo(() => {
    const rows = topRows();
    const m = merge();
    if (!wordWrap() || !m) return fixedLayout(rows.length);
    const w = wrapTop();
    return rowLayout(rows.length, (i) => {
      const c = m.chunks[rows[i].ci];
      const j = rows[i].j;
      return Math.max(w(c.left[j]).length, w(c.base[j]).length, w(c.right[j]).length);
    });
  });
  const outLayout = createMemo(() => {
    const rows = outRows();
    if (!wordWrap()) return fixedLayout(rows.length);
    const w = wrapBot();
    return rowLayout(rows.length, (i) => w(rows[i].text).length);
  });

  const sameChanges = () => merge()?.chunks.filter((c) => c.kind === "both").length ?? 0;
  const unresolved = () => choices().filter((_, i) => choiceAt(i) === null && merge()?.chunks[i].kind === "conflict").length;

  function selectChunk(ci: number, scroll = true) {
    setSel(ci);
    if (!scroll) return;
    const t = chunkTopStart()[ci];
    if (t !== undefined) top.scrollTop = Math.max(0, topLayout().top(t) * editorRowHeight() - vpTop.height() / 3);
    const o = chunkOutStart()[ci];
    if (o !== undefined) bottom.scrollTop = Math.max(0, outLayout().top(o) * editorRowHeight() - vpBot.height() / 3);
  }

  function nav(dir: 1 | -1, conflictsOnly: boolean) {
    const m = merge();
    if (!m) return;
    const kinds = FILTER_KINDS[mergeFilter()];
    for (let i = sel() + dir; i >= 0 && i < m.chunks.length; i += dir) {
      const k = shownKind(m.chunks[i]);
      if (!kinds.includes(k)) continue;
      if (conflictsOnly ? k === "conflict" : k !== "stable") return selectChunk(i);
    }
    setMessage("No more " + (conflictsOnly ? "conflicts." : "changes."));
  }

  function choose(ch: Choice) {
    const ci = sel();
    if (ci < 0 || !merge() || shownKind(merge()!.chunks[ci]) === "stable") return setMessage("Select a change or conflict first.");
    const c = [...choices()];
    undoStack.push(choices());
    redoStack.length = 0;
    c[ci] = ch;
    setChoices(c);
    setDirty(true);
  }

  const undoStack: Choice[][] = [];
  const redoStack: Choice[][] = [];
  function undoChoice(from: Choice[][], to: Choice[][]) {
    const prev = from.pop();
    if (!prev) return;
    to.push(choices());
    setChoices(prev);
    setDirty(true);
  }

  async function saveOutput(): Promise<boolean> {
    let p = outputPath();
    if (!p) {
      const picked = await saveDialog({ defaultPath: path(0) || undefined });
      if (!picked) return false;
      p = picked;
      const paths = [...tab().paths];
      paths[3] = p;
      updateTab(tab().id, { paths, output: p });
    }
    if (unresolved() && !(await ask(`${unresolved()} conflict(s) are unresolved and will be written with conflict markers. Save anyway?`, { kind: "warning" })))
      return false;
    const base = outFile() ?? files()[2] ?? files()[0];
    try {
      await api.saveText({
        path: p,
        lines: outRows().map((r) => r.text),
        encoding: base?.encoding ?? "UTF-8",
        bom: base?.bom ?? false,
        eol: base?.eol === "Mixed" ? "LF" : base?.eol ?? "LF",
        finalNewline: base?.finalNewline ?? true,
        backup: settings.backupOnSave && !props.tab.noBackups,
        backupKind: settings.backupKind,
        backupDir: settings.backupDir || null,
      });
      setDirty(false);
      setMessage(`Saved ${p}`);
      return true;
    } catch (e) {
      setMessage(`Save failed: ${errText(e)}`);
      return false;
    }
  }

  const isChange = () => sel() >= 0 && !!merge() && shownKind(merge()!.chunks[sel()]) !== "stable";

  /** Take Left/Right File and Open Next: the whole output becomes that side, is saved, and the next file opens. */
  async function takeFileAndNext(side: "left" | "right") {
    const m = merge();
    if (!m) return;
    undoStack.push(choices());
    setChoices(m.chunks.map((c) => (c.kind === "stable" ? "base" : side)));
    setDirty(true);
    if (!(await saveOutput())) return;
    const msg = await stepDiffFile(tab(), 1);
    if (msg) setMessage(msg);
  }

  /** Output text matches of the find bar, as [row, chunk]. */
  function findPattern(): RegExp | null {
    const pat = searchPattern(findQuery(), findCase(), findRegex());
    if (typeof pat === "string") {
      setMessage(pat);
      return null;
    }
    return findQuery() ? pat : null;
  }
  function findOut(dir: 1 | -1) {
    const pat = findPattern();
    if (!pat) return setFindOpen(true);
    const rows = outRows();
    const n = rows.length;
    const from = findRow() < 0 && dir === -1 ? n : findRow();
    const hit = Array.from({ length: n }, (_, k) => (((from + dir * (k + 1)) % n) + n) % n).find((i) => {
      pat.lastIndex = 0;
      return !rows[i].marker && pat.test(rows[i].text);
    });
    if (hit === undefined) return setMessage(`“${findQuery()}” not found in the output.`);
    setMessage("");
    setFindRow(hit);
    selectChunk(rows[hit].ci, false);
    bottom.scrollTop = Math.max(0, outLayout().top(hit) * editorRowHeight() - vpBot.height() / SCROLL_MARGIN);
  }
  /** Replaces matches in the output section of the found row (or every section), as an edited section. */
  function replaceOut(all: boolean) {
    const pat = findPattern();
    const m = merge();
    if (!pat || !m) return;
    const text = findRegex() ? replaceText() : replaceText().replaceAll("$", "$$$$");
    const found = findRow() >= 0 ? [outRows()[findRow()]?.ci] : [];
    const targets = all ? m.chunks.map((_, ci) => ci) : found;
    const next = [...choices()];
    const changed = targets.filter((ci): ci is number => ci !== undefined).filter((ci) => {
      const cur = chunkOutput(m.chunks[ci], choiceAt(ci));
      if (!cur) return false;
      const out = cur.map((l) => l.replace(pat, text));
      if (out.every((l, i) => l === cur[i])) return false;
      next[ci] = { custom: out };
      return true;
    });
    if (!changed.length) return all ? setMessage(`“${findQuery()}” not found in the output.`) : findOut(1);
    undoStack.push(choices());
    redoStack.length = 0;
    setChoices(next);
    setDirty(true);
    if (all) setMessage(`Replaced in ${changed.length} section(s).`);
    else findOut(1);
  }
  registerCommands(tab().id, [
    ...sessionCommands({
      tab,
      title: "Text Merge",
      dirty,
      notify: setMessage,
      info: { enabled: () => !!merge(), lines: () => mergeInfo(merge()!.chunks) },
      parents: { label: "Merge Parent Folders", kind: "fmerge", paths: () => [path(0), path(1), path(2), outputPath()] },
    }),
    { id: "reload", menu: "Session", group: "files", label: "Reload", keys: "F5", run: loadAll },
    { id: "save", menu: "File", label: "Save Output", keys: "Ctrl+S", run: () => void saveOutput() },
    { id: "undo", menu: "Edit", group: "undo", label: "Undo", keys: "Ctrl+Z", run: () => undoChoice(undoStack, redoStack) },
    { id: "redo", menu: "Edit", group: "undo", label: "Redo", keys: "Ctrl+Y", altKeys: ["Shift+Ctrl+Z"], run: () => undoChoice(redoStack, undoStack) },
    { id: "take-left", menu: "Edit", group: "take", label: "Take Left", keys: "Ctrl+L", enabled: isChange, run: () => choose("left") },
    { id: "take-right", menu: "Edit", group: "take", label: "Take Right", keys: "Ctrl+R", enabled: isChange, run: () => choose("right") },
    { id: "take-base", menu: "Edit", group: "take", label: "Take Center", enabled: isChange, run: () => choose("base") },
    { id: "take-lr", menu: "Edit", group: "take", label: "Take Left Then Right", keys: "Ctrl+B", enabled: isChange, run: () => choose("lr") },
    { id: "take-rl", menu: "Edit", group: "take", label: "Take Right Then Left", keys: "Shift+Ctrl+B", enabled: isChange, run: () => choose("rl") },
    { id: "favor-left", menu: "Edit", group: "favor", label: "Favor Left Changes", checked: () => favor() === "left", run: () => toggleFavor("left") },
    { id: "favor-right", menu: "Edit", group: "favor", label: "Favor Right Changes", checked: () => favor() === "right", run: () => toggleFavor("right") },
    { id: "edit", menu: "Edit", group: "edit", label: "Edit Output Section…", keys: "F2", enabled: isChange, run: () => setEditChunk(sel()) },
    { id: "unresolve", menu: "Edit", group: "edit", label: "Mark Unresolved", enabled: isChange, run: () => choose(null) },
    { id: "next-diff", menu: "Search", group: "diff", label: "Next Difference Section", keys: "Ctrl+N", run: () => nav(1, false) },
    { id: "prev-diff", menu: "Search", group: "diff", label: "Previous Difference Section", keys: "Ctrl+P", run: () => nav(-1, false) },
    { id: "next-conflict", menu: "Search", group: "conflict", label: "Next Conflict Section", keys: "Alt+N", run: () => nav(1, true) },
    { id: "prev-conflict", menu: "Search", group: "conflict", label: "Previous Conflict Section", keys: "Alt+P", run: () => nav(-1, true) },
    ...(Object.keys(FILTER_LABEL) as MergeFilter[]).map((f) => ({
      id: `show-${f}`, menu: "View" as const, group: "show", label: FILTER_LABEL[f], checked: () => mergeFilter() === f, run: () => setOpt("mergeFilter", f),
    })),
    { id: "show-context", menu: "View", group: "show", label: "Show Context", checked: showContext, enabled: () => mergeFilter() !== "all", run: () => setOpt("mergeContext", !showContext()) },
    { id: "ignore-same", menu: "View", group: "filter", label: "Ignore Same Changes", checked: ignoreSame, run: toggleIgnoreSame },
    { id: "hide-center", menu: "View", group: "panes", label: "Hide Center Pane", checked: hideCenter, run: () => setOpt("hideCenter", !hideCenter()) },
    { id: "detach-output", menu: "View", group: "panes", label: "Detached Output Pane", checked: detached, run: () => setOpt("detachedOutput", !detached()) },
    { id: "take-left-file", menu: "Edit", group: "file", label: "Take Left File and Open Next Difference", visible: () => !!tab().fileNav, enabled: () => !!merge(), run: () => takeFileAndNext("left") },
    { id: "take-right-file", menu: "Edit", group: "file", label: "Take Right File and Open Next Difference", visible: () => !!tab().fileNav, enabled: () => !!merge(), run: () => takeFileAndNext("right") },
    { id: "find", menu: "Search", group: "find", label: "Find in Output…", keys: "Ctrl+F", inInputs: true, run: () => setFindOpen(true) },
    { id: "find-next", menu: "Search", group: "find", label: "Find Next", keys: "F3", run: () => findOut(1) },
    { id: "find-prev", menu: "Search", group: "find", label: "Find Previous", keys: "Shift+F3", run: () => findOut(-1) },
    { id: "replace", menu: "Search", group: "find", label: "Replace in Output…", keys: "Ctrl+H", inInputs: true, run: () => (setFindOpen(true), setReplaceOpen(true)) },
    { id: "word-wrap", menu: "View", group: "wrap", label: "Word Wrap", keys: "Alt+Z", checked: wordWrap, run: toggleWordWrap },
  ]);

  function setPath(i: number, p: string) {
    const paths = [...tab().paths];
    while (paths.length < 4) paths.push("");
    paths[i] = p;
    updateTab(tab().id, { paths, ...(i === 3 ? { output: p } : {}) });
    if (i < 3) void loadAll().then(() => persistSession(tab()));
  }
  /** Replaces the given inputs (left, right, base) at once. */
  function setInputs(next: (string | undefined)[]) {
    const paths = [...tab().paths];
    while (paths.length < 4) paths.push("");
    next.slice(0, 3).forEach((p, i) => p !== undefined && (paths[i] = p));
    updateTab(tab().id, { paths });
    void loadAll().then(() => persistSession(tab()));
  }

  const kindClass = (ci: number) => {
    const c = merge()?.chunks[ci];
    return `ck-${c ? shownKind(c) : undefined}`;
  };

  const cell = (c: Chunk, j: number, which: "left" | "base" | "right", start: number) => {
    const arr = c[which];
    const k = shownKind(c);
    const changed =
      (which === "left" && (k === "left" || k === "both" || k === "conflict")) ||
      (which === "right" && (k === "right" || k === "both" || k === "conflict")) ||
      (which === "base" && k !== "stable");
    return (
      <div class="mcell" classList={{ filler: j >= arr.length, changed }}>
        <span class="ln">{j < arr.length ? start + j + 1 : ""}</span>
        <span class="tx">
          <WrappedText text={arr[j] ?? ""} starts={wrapTop()(arr[j])} cls="" />
        </span>
      </div>
    );
  };

  const winTop = createMemo(() => {
    const rows = topRows();
    const { start, end } = layoutRange(topLayout(), rows.length, vpTop.scrollTop(), vpTop.height(), editorRowHeight());
    const items: { i: number; ci: number; j: number }[] = [];
    for (let i = start; i < end; i++) items.push({ i, ...rows[i] });
    return items;
  });
  const winBot = createMemo(() => {
    const rows = outRows();
    const { start, end } = layoutRange(outLayout(), rows.length, vpBot.scrollTop(), vpBot.height(), editorRowHeight());
    const items: { i: number; r: (typeof rows)[number] }[] = [];
    for (let i = start; i < end; i++) items.push({ i, r: rows[i] });
    return items;
  });

  return (
    <div
      class="view"
      ref={(el) => dropTarget(el, sideDrop({
        el: () => el, folders: false, sides: 3, apply: setInputs,
        // The panes show left, base and right from left to right.
        sideAt: (p) => {
          const r = el.getBoundingClientRect();
          return [0, 2, 1][Math.min(2, Math.max(0, Math.floor(((p.x - r.left) / r.width) * 3)))];
        },
      }))}
    >
      <div class="toolbar">
        <Btn icon="prev" title="Previous change" kbd={displayKeys("Ctrl+P")} onClick={() => nav(-1, false)}>Prev Change</Btn>
        <Btn icon="next" title="Next change" kbd={displayKeys("Ctrl+N")} onClick={() => nav(1, false)}>Next Change</Btn>
        <Btn icon="prevConflict" title="Previous conflict" kbd={displayKeys("Alt+P")} onClick={() => nav(-1, true)}>Prev Conflict</Btn>
        <Btn icon="nextConflict" title="Next conflict" kbd={displayKeys("Alt+N")} onClick={() => nav(1, true)}>Next Conflict</Btn>
        <span class="sep" />
        <Btn icon="takeLeft" title="Take left" kbd={displayKeys("Ctrl+L")} onClick={() => choose("left")}>Take Left</Btn>
        <Btn icon="takeBase" title="Take center/base" onClick={() => choose("base")}>Take Base</Btn>
        <Btn icon="takeRight" title="Take right" kbd={displayKeys("Ctrl+R")} onClick={() => choose("right")}>Take Right</Btn>
        <Btn icon="leftRight" title="Take left then right" kbd={displayKeys("Ctrl+B")} onClick={() => choose("lr")}>Left+Right</Btn>
        <Btn icon="rightLeft" title="Take right then left" kbd={displayKeys("Shift+Ctrl+B")} onClick={() => choose("rl")}>Right+Left</Btn>
        <Btn icon="edit" title="Edit output for this section" onClick={() => sel() >= 0 && setEditChunk(sel())}>Edit</Btn>
        <Btn icon="unresolve" title="Mark section unresolved" onClick={() => choose(null)}>Unresolve</Btn>
        <span class="sep" />
        <Btn
          icon="minor"
          title="Ignore whitespace when detecting changes"
          active={rules().ignoreTrailingWs}
          onClick={async () => {
            const on = !rules().ignoreTrailingWs;
            setRules({ ...strictRules(), ignoreLeadingWs: on, ignoreTrailingWs: on, ignoreEmbeddedWs: on });
            await recompute();
          }}
        >
          Ignore whitespace
        </Btn>
        <Btn icon="wrap" title="Wrap long lines" kbd={displayKeys("Alt+Z")} active={wordWrap()} onClick={toggleWordWrap}>Wrap</Btn>
        <select class="merge-filter" title="Display filter" value={mergeFilter()} onChange={(e) => setOpt("mergeFilter", e.currentTarget.value)}>
          {(Object.keys(FILTER_LABEL) as MergeFilter[]).map((f) => <option value={f}>{FILTER_LABEL[f].replace("Show ", "")}</option>)}
        </select>
        <Btn icon="refresh" title="Reload inputs" kbd="F5" onClick={loadAll}>Refresh</Btn>
        <Btn icon="save" title="Save output" kbd={displayKeys("Ctrl+S")} onClick={() => void saveOutput()}>Save Output</Btn>
      </div>
      <Show when={findOpen()}>
        <FindBar
          query={findQuery()}
          onQuery={setFindQuery}
          matchCase={findCase()}
          onMatchCase={setFindCase}
          regex={findRegex()}
          onRegex={setFindRegex}
          onFind={findOut}
          onClose={() => (setFindOpen(false), setReplaceOpen(false))}
          replace={replaceOpen() ? { value: replaceText(), onValue: setReplaceText, onReplace: () => replaceOut(false), onReplaceAll: () => replaceOut(true) } : undefined}
        />
      </Show>
      <div class="paths three" classList={{ "no-center": hideCenter() }}>
        {(hideCenter() ? PANES_NO_CENTER : PANES).map((i) => (
          <div class="labeled">
            <span class="plabel">{LABELS[i]}</span>
            <PathBar side={i} value={path(i)} title={tab().titles?.[i]} onCommit={(p) => setPath(i, p)} info={errors()[i] ? <span class="err-text">{errors()[i]}</span> : undefined} />
          </div>
        ))}
      </div>
      <div class="mtop" classList={{ wrapped: wordWrap(), "no-center": hideCenter(), "out-detached": detached() }} ref={top} {...paneFocus.paneProps("top")} onScroll={(e) => vpTop.onScrollTop(e.currentTarget.scrollTop)}>
        <div style={{ height: `${topLayout().total * editorRowHeight()}px`, position: "relative" }}>
          <div class="wrap-ruler" aria-hidden="true" ref={rulerTop}>
            <div class="mcell">
              <span class="ln" />
              <span class="wrap-area">
                <span class="wrap-probe">{PROBE}</span>
              </span>
            </div>
            <div class="mcell" />
            <div class="mcell" />
          </div>
          <Index each={winTop()}>
            {(it) => {
              const c = () => merge()!.chunks[it().ci];
              return (
                <div
                  class="mrow"
                  classList={{ [kindClass(it().ci)]: true, sel: sel() === it().ci, cstart: it().j === 0 }}
                  style={{
                    top: `${topLayout().top(it().i) * editorRowHeight()}px`,
                    height: wordWrap() ? `${topLayout().lines(it().i) * editorRowHeight()}px` : undefined,
                  }}
                  onMouseDown={() => selectChunk(it().ci, false)}
                  onDblClick={() => selectChunk(it().ci)}
                  onContextMenu={(e) => showContextMenu(e, tab().id, MERGE_MENU)}
                >
                  {cell(c(), it().j, "left", c().leftStart)}
                  <Show when={!hideCenter()}>{cell(c(), it().j, "base", c().baseStart)}</Show>
                  {cell(c(), it().j, "right", c().rightStart)}
                </div>
              );
            }}
          </Index>
        </div>
      </div>
      <div class="merge-output" classList={{ detached: detached() }}>
      <div class="labeled outbar">
        <span class="plabel">{LABELS[3]}</span>
        <PathBar value={outputPath()} title={tab().titles?.[3]} saveDialog onCommit={(p) => setPath(3, p)} dirty={dirty()} />
        <Show when={detached()}>
          <button class="icon-btn" title="Dock the output pane" onClick={() => setOpt("detachedOutput", false)}>⤓</button>
        </Show>
      </div>
      <div class="mbottom" classList={{ wrapped: wordWrap() }} ref={bottom} {...paneFocus.paneProps("bottom")} onScroll={(e) => vpBot.onScrollTop(e.currentTarget.scrollTop)}>
        <div style={{ height: `${outLayout().total * editorRowHeight()}px`, position: "relative" }}>
          <div class="wrap-ruler" aria-hidden="true" ref={rulerBot}>
            <span class="ln" />
            <span class="wrap-area">
              <span class="wrap-probe">{PROBE}</span>
            </span>
          </div>
          <Index each={winBot()}>
            {(it) => (
              <div
                class="orow"
                classList={{ [kindClass(it().r.ci)]: true, sel: sel() === it().r.ci, marker: !!it().r.marker, conflict: !!it().r.conflict, found: findRow() === it().i }}
                style={{
                  top: `${outLayout().top(it().i) * editorRowHeight()}px`,
                  height: wordWrap() ? `${outLayout().lines(it().i) * editorRowHeight()}px` : undefined,
                }}
                onMouseDown={() => selectChunk(it().r.ci, false)}
                onDblClick={() => selectChunk(it().r.ci)}
                onContextMenu={(e) => showContextMenu(e, tab().id, MERGE_MENU)}
              >
                <span class="ln">{it().i + 1}</span>
                <span class="tx">
                  <WrappedText text={it().r.text} starts={wrapBot()(it().r.text)} cls="" />
                </span>
              </div>
            )}
          </Index>
        </div>
      </div>
      </div>
      <div class="statusbar">
        <Show when={merge()}>
          {(m) => (
            <span>
              {m().changes} change(s) merged
              <Show when={ignoreSame() && sameChanges() > 0}> ({sameChanges()} same on both sides, hidden)</Show> ·{" "}
              <span classList={{ "st-diff": unresolved() > 0, "st-same": unresolved() === 0 }}>
                {unresolved()} of {m().conflicts} conflict(s) unresolved
              </span>
            </span>
          )}
        </Show>
        <span class="muted">{message()}</span>
      </div>
      <Show when={editChunk() !== null}>
        {(() => {
          const ci = editChunk()!;
          const c = merge()!.chunks[ci];
          const current = chunkOutput(c, choiceAt(ci)) ?? [...c.left, ...c.right];
          let ta!: HTMLTextAreaElement;
          return (
            <Modal title="Edit merged section" onClose={() => setEditChunk(null)} wide>
              <textarea class="edit-all" ref={ta} value={current.join("\n")} spellcheck={false} />
              <div class="modal-actions">
                <button onClick={() => setEditChunk(null)}>Cancel</button>
                <button
                  class="primary"
                  onClick={() => {
                    setSel(ci);
                    choose({ custom: ta.value.length ? ta.value.split(/\r\n|\n|\r/) : [] });
                    setEditChunk(null);
                  }}
                >
                  Apply
                </button>
              </div>
            </Modal>
          );
        })()}
      </Show>
    </div>
  );
}

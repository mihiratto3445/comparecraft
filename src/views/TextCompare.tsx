import { ask, emit, isEmbedded, listen, open as openDialog, save as saveDialog, readText, writeText } from "../host";
import { settings } from "../settings";
import { batch, createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { api, basename, defaultRules, errText, fmtSize, fmtTime, type DiffResult, type Row, type Rules, type TextFile } from "../api";
import { Btn, editorRowHeight, EolMark, Modal, PathBar, usePaneFocus, useViewport } from "../components/common";
import { mapOffset, ordered, type TextPos, type TextSel } from "../textSelection";
import { dropTarget, sideDrop } from "../fileDrop";
import { showContextMenu } from "../components/ContextMenu";
import { externalCommands, shellWords } from "../components/external";
import FindBar, { searchPattern } from "../components/FindBar";
import { clipTokens, RichText } from "../components/RichText";
import { tokenizeLines, type Token } from "../grammar";
import { textFormatFor, type FileFormat } from "../fileFormats";
import { FormatPanel, convertOnSave, convertOnLoad } from "../components/FormatPanel";
import { AlignDetails, HexDetails } from "../components/TextDetails";
import { promptText } from "../components/Prompt";
import { dispatchKey, displayKeys, registerCommands, type Command, type MenuRef } from "../commands";
import { openTab, persistSession, reportComparison, updateTab, type Tab } from "../store";
import { isArchiveFile } from "../archivePath";
import { textStatus, type ComparisonStatus } from "../comparisonStatus";
import { textInfo } from "../components/InfoDialog";
import { saveSession as saveNamedSession, sessionCommands } from "./sessionMenu";
import { ReplacementDialog, RulesPanel } from "../components/RulesPanel";
import { SessionButtons, SessionSaveButton } from "../components/SessionTools";
import { expandTabs, monoCharWidth, wrapCount, wrapSegments } from "../wrap";

type Side = 0 | 1;
type Filter = "all" | "diffs" | "context" | "same";
/** What the pane under the editor shows (View › Details). */
type DetailsMode = "text" | "hex" | "align";
/** A manual alignment boundary: left line `l` and right line `r` start a new aligned segment. */
type Cut = { l: number; r: number };

const other = (s: Side): Side => (s === 0 ? 1 : 0);
/** Tab width when neither the file format nor the options set one. */
const DEFAULT_TAB = 4;
/** Combined size above which binary files wait for "Compare as text anyway" (1 MiB). */
const BINARY_TEXT_LIMIT = 1 << 20;
/** Keys that edit text inside the line editor even with Ctrl/Alt/Cmd held (select all, clipboard, undo, word moves). */
const LINE_EDIT_KEYS: ReadonlySet<string> = new Set(["a", "c", "v", "x", "z", "y", "arrowleft", "arrowright", "backspace", "delete", "home", "end", "control", "alt", "meta", "shift"]);
const keyOf = (s: Side) => (s === 0 ? "l" : "r") as "l" | "r";
const splitLines = (t: string) => {
  const a = t.split(/\r\n|\n|\r/);
  if (a.length > 1 && a[a.length - 1] === "") a.pop();
  return a;
};

async function clipRead(): Promise<string> {
  try {
    return await readText();
  } catch {
    return navigator.clipboard.readText();
  }
}
async function clipWrite(t: string) {
  try {
    await writeText(t);
  } catch {
    await navigator.clipboard.writeText(t);
  }
}

/** Keeps cuts inside the files and strictly increasing on both sides. */
function normCuts(cs: Cut[], nl: number, nr: number): Cut[] {
  const sorted = cs.filter((c) => c.l >= 0 && c.r >= 0 && c.l <= nl && c.r <= nr).sort((x, y) => x.l - y.l || x.r - y.r);
  const out: Cut[] = [];
  let [pl, pr] = [0, 0];
  for (const c of sorted) {
    if (c.l < pl || c.r < pr || (c.l === pl && c.r === pr) || (c.l === nl && c.r === nr)) continue;
    out.push(c);
    [pl, pr] = [c.l, c.r];
  }
  return out;
}

/** Compares each manually aligned segment separately and joins the results. */
async function diffSegments(l: string[], r: string[], rules: Rules, cs: Cut[]): Promise<DiffResult> {
  const pts = normCuts(cs, l.length, r.length);
  if (!pts.length) return api.diffTexts(l, r, rules);
  const b = [{ l: 0, r: 0 }, ...pts, { l: l.length, r: r.length }];
  const parts = await Promise.all(b.slice(1).map((e, i) => api.diffTexts(l.slice(b[i].l, e.l), r.slice(b[i].r, e.r), rules)));
  const out: DiffResult = { rows: [], hunks: [], important: 0, unimportant: 0, sameLines: 0, identical: true };
  parts.forEach((p, i) => {
    const rowOff = out.rows.length;
    const hOff = out.hunks.length;
    for (const row of p.rows)
      out.rows.push({
        ...row,
        l: row.l === undefined ? undefined : row.l + b[i].l,
        r: row.r === undefined ? undefined : row.r + b[i].r,
        h: row.h === undefined ? undefined : row.h + hOff,
      });
    for (const h of p.hunks) out.hunks.push({ ...h, start: h.start + rowOff, end: h.end + rowOff });
    out.important += p.important;
    out.unimportant += p.unimportant;
    out.sameLines += p.sameLines;
    out.identical &&= p.identical;
  });
  return out;
}

/** Content key of a difference section, so "Ignored" survives recomparison. */
function hunkKey(res: DiffResult, h: number, l: string[], r: string[]) {
  const hk = res.hunks[h];
  const a: string[] = [];
  const b: string[] = [];
  for (let i = hk.start; i < hk.end; i++) {
    const row = res.rows[i];
    if (row.l !== undefined) a.push(l[row.l]);
    if (row.r !== undefined) b.push(r[row.r]);
  }
  return JSON.stringify([a, b]);
}

function lowerBound(a: number[], x: number) {
  let lo = 0,
    hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

export default function TextCompare(props: { tab: Tab; active: boolean }) {
  const tab = () => props.tab;
  const [meta, setMeta] = createSignal<[TextFile | null, TextFile | null]>([null, null]);
  const [L, setL] = createSignal<string[]>([]);
  const [R, setR] = createSignal<string[]>([]);
  const [dirty, setDirty] = createSignal<[boolean, boolean]>([false, false]);
  const [errors, setErrors] = createSignal<[string, string]>(["", ""]);
  const [rules, setRules] = createSignal<Rules>({ ...defaultRules(), ...((tab().options.rules as Rules) ?? {}) });
  const [ignoreUnimportant, setIgnoreUnimportant] = createSignal((tab().options.ignoreUnimportant as boolean) ?? false);
  const [wrap, setWrap] = createSignal((tab().options.wordWrap as boolean) ?? false);
  /** View > Visible Whitespace: draws spaces, tabs and line endings. */
  const [showWs, setShowWs] = createSignal((tab().options.visibleWhitespace as boolean) ?? false);
  /** All three whitespace rules on: the "Ignore whitespace" toolbar toggle's state. */
  const wsIgnored = () => rules().ignoreLeadingWs && rules().ignoreTrailingWs && rules().ignoreEmbeddedWs;
  const [result, setResult] = createSignal<DiffResult | null>(null);
  const [filter, setFilter] = createSignal<Filter>("all");
  const [cur, setCur] = createSignal(-1);
  const [selRow, setSelRow] = createSignal(-1);
  const [selSide, setSelSide] = createSignal<Side>(0);
  const paneFocus = usePaneFocus<Side>(0, setSelSide);
  /** Other end of a line (row range) selection, or -1 when only the caret row is selected. */
  const [selAnchor, setSelAnchor] = createSignal(-1);
  /** Text selected by dragging; its rows are mirrored into the row selection above. */
  const [textSel, setTextSel] = createSignal<TextSel | null>(null);
  const [cuts, setCuts] = createSignal<Cut[]>([]);
  const [alignFrom, setAlignFrom] = createSignal<{ side: Side; line: number } | null>(null);
  const [ignoredKeys, setIgnoredKeys] = createSignal<Set<string>>(new Set());
  const [replacing, setReplacing] = createSignal<{ from: string; to: string } | null>(null);
  const [editing, setEditing] = createSignal<{ ri: number; side: Side; initial?: string; caret?: number } | null>(null);
  const [showRules, setShowRules] = createSignal(false);
  const [editAll, setEditAll] = createSignal<Side | null>(null);
  const [backup, setBackup] = createSignal(settings.backupOnSave);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal("");
  // `b` is each side's disk baseline id when the entry was taken: undoing or redoing across a load
  // or save leaves text that differs from the file, so that side is dirty whatever `d` says.
  const history: { l: string[]; r: string[]; d: [boolean, boolean]; b: [number, number]; e?: [boolean[], boolean[]] }[] = [];
  const future: typeof history = [];
  let baseSeq = 0;
  let base: [number, number] = [0, 0];
  const newBase = (s: Side) => {
    base = [...base] as [number, number];
    base[s] = ++baseSeq;
  };
  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findCase, setFindCase] = createSignal(false);
  const [findRegex, setFindRegex] = createSignal(false);
  const [replaceOpen, setReplaceOpen] = createSignal(false);
  const [replaceText, setReplaceText] = createSignal("");
  /** View › Syntax Highlighting (per tab, defaulting to the program option). */
  const [syntax, setSyntax] = createSignal((tab().options.syntaxHighlight as boolean | undefined) ?? settings.syntaxHighlight);
  const [detailsMode, setDetailsMode] = createSignal<DetailsMode>((tab().options.detailsMode as DetailsMode | undefined) ?? "text");
  const [showFormat, setShowFormat] = createSignal(false);
  /** Bookmarked lines, as "side:line". */
  const [bookmarks, setBookmarks] = createSignal<Set<string>>(new Set());
  /** Lines changed since the side was loaded or saved (Next/Previous Edit). */
  const [edited, setEdited] = createSignal<[boolean[], boolean[]]>([[], []]);
  /** Session › File Format: the chosen format name ("" picks one by file name). */
  const formatName = () => (tab().options.format as string | undefined) ?? "";
  const format = createMemo<FileFormat | undefined>(() => textFormatFor([tab().paths[0] ?? "", tab().paths[1] ?? ""], formatName() || undefined));
  /** Session Settings › Format › Encoding per side ("" detects it). */
  const encodings = () => (tab().options.encodings as [string, string] | undefined) ?? ["", ""];
  let findInput: HTMLInputElement | undefined;

  let paneL!: HTMLDivElement;
  let paneR!: HTMLDivElement;
  /** Character offset of the last plain click, so typing inserts where the user clicked. */
  let caretHint: { ri: number; side: Side; offset: number | undefined } | null = null;
  const vp = useViewport(() => paneL);
  let overview!: HTMLDivElement;
  const mapViewport = useViewport(() => overview);

  const lines = (s: Side) => (s === 0 ? L() : R());
  const setLines = (s: Side, v: string[]) => (s === 0 ? setL(v) : setR(v));
  const readOnly = (s: Side) => !!tab().readOnly?.[s] || !!meta()[s]?.readOnly || (!!format()?.convert?.disableEditing && !!format()?.convert?.load);
  const loadSeq: [number, number] = [0, 0];
  const isBinary = () => !!(meta()[0]?.binary || meta()[1]?.binary);
  /** "Compare as text anyway" was chosen for the binary files now loaded. */
  const [textAnyway, setTextAnyway] = createSignal(false);
  /** Large binary files aren't diffed as text until asked: it can take minutes and shows nothing useful. */
  const binaryHeld = () => isBinary() && !textAnyway() && (meta()[0]?.size ?? 0) + (meta()[1]?.size ?? 0) > BINARY_TEXT_LIMIT;
  const bothArchives = () => !isEmbedded() && [0, 1].every((s) => isArchiveFile(tab().paths[s] ?? ""));

  async function loadSide(s: Side, path: string, content?: string[]) {
    const seq = ++loadSeq[s];
    token++;
    loadingSides++;
    clearTimeout(timer);
    let file: TextFile | null = null;
    let err = "";
    if (content) {
      setLines(s, content);
      scanMaxCh(s);
    } else if (path) {
      try {
        file = await convertOnLoad(path, encodings()[s], textFormatFor([path], formatName() || undefined));
      } catch (e) {
        err = errText(e);
      }
      if (seq !== loadSeq[s] || path !== (tab().paths[s] ?? "")) {
        loadingSides--;
        return;
      }
    }
    // Update from the latest state after the await; both sides may load concurrently.
    batch(() => {
      setCuts([]);
      // The old result describes the old file: drop it so the status says "Comparing…", not a stale verdict.
      setResult(null);
      setTextAnyway(false);
      if (!content) {
        setLines(s, file?.lines ?? []);
        scanMaxCh(s);
      }
      const m = [...meta()] as [TextFile | null, TextFile | null];
      m[s] = file;
      setMeta(m);
      const errs = [...errors()] as [string, string];
      errs[s] = err;
      setErrors(errs);
      const d = [...dirty()] as [boolean, boolean];
      d[s] = false;
      setDirty(d);
      clearEdited(s);
      setBookmarks(new Set([...bookmarks()].filter((b) => !b.startsWith(`${s}:`))));
      newBase(s);
    });
    loadingSides--;
  }

  let token = 0;
  let loadingSides = 0;
  let timer: number | undefined;
  let goFirst = settings.nextDiffLoadFirst;
  function recompute(immediate = false) {
    clearTimeout(timer);
    const t = ++token;
    const run = async () => {
      const [l, r] = [L(), R()];
      const paths = [...tab().paths];
      const clean = !dirty()[0] && !dirty()[1] && loadingSides === 0;
      const publish = (outcome: ComparisonStatus) => {
        if (clean && t === token && L() === l && R() === r && !dirty()[0] && !dirty()[1] && loadingSides === 0)
          reportComparison(tab(), paths, outcome);
      };
      setBusy(true);
      try {
        const error = errors().filter(Boolean).join("\n");
        if (error) {
          setResult(null);
          setMessage(error);
          publish({ status: "error", error });
          return;
        }
        if (binaryHeld()) {
          setResult(null);
          return;
        }
        const fmt = format();
        const withEols: Rules = {
          ...rules(),
          leftEol: meta()[0]?.eol,
          rightEol: meta()[1]?.eol,
          grammar: fmt?.grammar ?? [],
          unimportantItems: rules().unimportantItems ?? fmt?.unimportant ?? [],
          linesIndependent: !!fmt?.linesIndependent,
          columnBased: !!fmt?.columnBased,
        };
        const res = applyIgnored(await diffSegments(l, r, withEols, cuts()), l, r);
        if (t === token) {
          setResultKeepingEditor(res);
          publish(textStatus(res));
          if (goFirst && res.hunks.length) {
            goFirst = false;
            queueMicrotask(() => nextHunk(1));
          }
        }
      } catch (e) {
        if (t === token) {
          setMessage(errText(e));
          publish({ status: "error", error: errText(e) });
        }
      } finally {
        if (t === token) setBusy(false);
      }
    };
    if (immediate) void run();
    else timer = window.setTimeout(run, 120);
  }
  onCleanup(() => { token++; loadSeq[0]++; loadSeq[1]++; clearTimeout(timer); });

  /** Marks the user's "Ignored" sections as unimportant. */
  function applyIgnored(res: DiffResult, l: string[], r: string[]): DiffResult {
    const ig = ignoredKeys();
    if (!ig.size) return res;
    res.hunks.forEach((hk, h) => {
      if (!ig.has(hunkKey(res, h, l, r))) return;
      hk.ignored = true;
      if (hk.important) {
        hk.important = false;
        res.important--;
        res.unimportant++;
      }
      for (let i = hk.start; i < hk.end; i++) if (res.rows[i].k !== "same") res.rows[i].k = "unimportant";
    });
    return res;
  }

  onMount(async () => {
    const [lp, rp] = [tab().paths[0] ?? "", tab().paths[1] ?? ""];
    // Text handed over by "Compare Selection to Clipboard" (not persisted).
    const content = tab().options.content as [string[] | null, string[] | null] | undefined;
    // Unsaved side text restored by an embedding host; loaded over the file and kept dirty.
    const restore = tab().options.restore as [string[] | null, string[] | null] | undefined;
    if (content || restore) {
      const { content: _, restore: __, ...rest } = tab().options;
      updateTab(tab().id, { options: rest });
    }
    await Promise.all([loadSide(0, lp, content?.[0] ?? undefined), loadSide(1, rp, content?.[1] ?? undefined)]);
    if (restore) {
      batch(() => {
        if (restore[0]) { setL(restore[0]); scanMaxCh(0); }
        if (restore[1]) { setR(restore[1]); scanMaxCh(1); }
        setDirty([!!restore[0], !!restore[1]]);
      });
    }
    recompute(true);

    if (lp || rp) void persistSession(tab());
  });

  onMount(() => {
    // Selecting text with the mouse selects the lines it touches (see trackTextSelection).
    document.addEventListener("selectionchange", trackTextSelection);
    document.addEventListener("keydown", typeToEdit);
    onCleanup(() => {
      document.removeEventListener("selectionchange", trackTextSelection);
      document.removeEventListener("keydown", typeToEdit);
    });
  });

  if (isEmbedded()) {
    // The embedding host reports edits to a side's source document made outside this view.
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<string>("file-changed", (e) => void externalChange(e.payload)).then((u) => (disposed ? u() : (unlisten = u)));
    onCleanup(() => {
      disposed = true;
      unlisten?.();
    });
    createEffect(() => {
      const d = dirty();
      const paths = [tab().paths[0] ?? "", tab().paths[1] ?? ""];
      // Sides without a file (revisions, clipboard) are persisted by value so a reload restores them.
      const content = [paths[0] ? null : L(), paths[1] ? null : R()];
      emit("text-state", {
        paths,
        titles: [...tab().titles],
        readOnly: [...tab().readOnly],
        options: content[0] || content[1] ? { ...tab().options, content } : tab().options,
        dirty: d,
        restore: [d[0] ? L() : null, d[1] ? R() : null],
      });
    });
  }

  async function externalChange(path: string) {
    for (const s of [0, 1] as Side[]) {
      if (!path || tab().paths[s] !== path) continue;
      if (dirty()[s]) {
        setMessage(`${basename(path)} changed outside this comparison. Reload before saving this side.`);
        continue;
      }
      await loadSide(s, path);
      recompute(true);
    }
  }

  createEffect(on(rules, (r) => {
    updateTab(tab().id, { options: { ...tab().options, rules: r } });
    recompute();
  }, { defer: true }));
  createEffect(on(ignoreUnimportant, (v) => updateTab(tab().id, { options: { ...tab().options, ignoreUnimportant: v } }), { defer: true }));
  createEffect(on(wrap, (v) => updateTab(tab().id, { options: { ...tab().options, wordWrap: v } }), { defer: true }));
  createEffect(on([syntax, detailsMode], ([sx, dm]) => updateTab(tab().id, { options: { ...tab().options, syntaxHighlight: sx, detailsMode: dm } }), { defer: true }));
  createEffect(on(format, () => recompute(), { defer: true }));

  /** Syntax tokens of each side's lines, when highlighting is on and the format has a grammar. */
  const tokens = createMemo<[Token[][] | null, Token[][] | null]>(() => {
    const g = format()?.grammar;
    if (!syntax() || !g?.length) return [null, null];
    const ind = !!format()?.linesIndependent;
    return [tokenizeLines(L(), g, ind), tokenizeLines(R(), g, ind)];
  });
  const tokensOf = (s: Side, line: number | undefined) => (line === undefined ? undefined : tokens()[s]?.[line]);
  createEffect(on(showWs, (v) => updateTab(tab().id, { options: { ...tab().options, visibleWhitespace: v } }), { defer: true }));
  /** The end-of-line marker for line `i` of side `s`, or "" for a last line without a line break. */
  const eolMark = (s: Side, i: number) => {
    const m = meta()[s];
    if (i === lines(s).length - 1 && m && !m.finalNewline) return "";
    return !m?.eol || m.eol === "Mixed" ? "¶" : m.eol;
  };
  createEffect(() => updateTab(tab().id, { dirty: dirty()[0] || dirty()[1] }));

  // Effective kind of a row given the "ignore unimportant" toggle.
  const kindOf = (row: Row) => (ignoreUnimportant() && row.k === "unimportant" ? "same" : row.k);
  const hunkActive = (h: number) => {
    const r = result();
    return !!r && (!ignoreUnimportant() || r.hunks[h].important);
  };

  const visible = createMemo(() => {
    const res = result();
    if (!res) return [] as number[];
    const f = filter();
    const rows = res.rows;
    const out: number[] = [];
    if (f === "all") {
      for (let i = 0; i < rows.length; i++) out.push(i);
    } else if (f === "same") {
      for (let i = 0; i < rows.length; i++) if (kindOf(rows[i]) === "same") out.push(i);
    } else if (f === "diffs") {
      for (let i = 0; i < rows.length; i++) if (kindOf(rows[i]) !== "same") out.push(i);
    } else {
      const C = settings.contextLines;
      let lastDiff = -Infinity;
      const isDiff = rows.map((r) => kindOf(r) !== "same");
      let nextDiff = Infinity;
      const next: number[] = new Array(rows.length);
      for (let i = rows.length - 1; i >= 0; i--) {
        if (isDiff[i]) nextDiff = i;
        next[i] = nextDiff;
      }
      for (let i = 0; i < rows.length; i++) {
        if (isDiff[i]) lastDiff = i;
        if (i - lastDiff <= C || next[i] - i <= C) out.push(i);
      }
    }
    return out;
  });

  const overviewMarks = createMemo(() => {
    if (filter() === "same") return [];
    const displayed = visible();
    return (result()?.hunks ?? []).flatMap((hunk, index) => {
      const start = lowerBound(displayed, hunk.start);
      const end = lowerBound(displayed, hunk.end);
      return hunkActive(index) && end > start ? [{ index, start, end, important: hunk.important }] : [];
    });
  });

  /** Gutter + line number chrome ahead of the text, matching the .tpane-inner width calc. */
  const CHROME_PX = 82;
  /** Columns of text that fit in a pane while wrapped; 0 keeps the unwrapped layout. */
  const wrapCols = createMemo(() => {
    if (!wrap() || !paneL) return 0;
    // Track font settings so a font change re-measures and re-wraps.
    void settings.editorFont;
    void editorRowHeight();
    const cs = getComputedStyle(paneL);
    const font = cs.font || `${cs.fontSize} ${cs.fontFamily}`;
    return Math.max(8, Math.floor((vp.width() - CHROME_PX) / monoCharWidth(font)));
  });
  /** Per-visible-row heights and offsets when wrapped; null keeps the uniform-height layout. */
  const layout = createMemo(() => {
    const cols = wrapCols();
    const vis = visible();
    const res = result();
    if (!cols || !res) return null;
    const rowH = editorRowHeight();
    const tabW = settings.tabSize || 4;
    const [l, r] = [L(), R()];
    const heights: number[] = new Array(vis.length);
    const offsets: number[] = new Array(vis.length + 1);
    let total = 0;
    for (let i = 0; i < vis.length; i++) {
      const row = res.rows[vis[i]];
      // Both sides share the taller segment count so aligned rows keep matching heights.
      const n = Math.max(
        row.l !== undefined ? wrapCount(l[row.l] ?? "", cols, tabW) : 1,
        row.r !== undefined ? wrapCount(r[row.r] ?? "", cols, tabW) : 1,
      );
      heights[i] = n * rowH;
      offsets[i] = total;
      total += heights[i];
    }
    offsets[vis.length] = total;
    return { heights, offsets, total };
  });
  const rowTop = (vi: number) => layout()?.offsets[vi] ?? vi * editorRowHeight();
  const rowHeight = (vi: number) => layout()?.heights[vi] ?? editorRowHeight();
  /** Visible row index at a scroll position. */
  const rowAtScroll = (top: number) => {
    const lay = layout();
    return lay ? Math.max(0, lowerBound(lay.offsets, top + 1) - 1) : Math.floor(top / editorRowHeight());
  };
  const contentHeight = () => Math.max(vp.height(), layout()?.total ?? visible().length * editorRowHeight());
  const maxScroll = () => Math.max(0, contentHeight() - vp.height());
  const overviewArea = createMemo(() => {
    const track = mapViewport.height();
    const height = Math.min(track, Math.max(4, track * vp.height() / Math.max(1, contentHeight())));
    const scroll = Math.max(0, Math.min(vp.scrollTop(), maxScroll()));
    return { top: maxScroll() ? scroll / maxScroll() * (track - height) : 0, height };
  });

  createEffect(on([visible, vp.height, editorRowHeight, layout], () => {
    queueMicrotask(() => {
      if (paneL?.isConnected && paneR?.isConnected && paneL.clientHeight > 0) scrollPanes(paneL.scrollTop);
    });
  }));

  const windowRows = createMemo(() => {
    const vis = visible();
    const lay = layout();
    let start: number, end: number;
    if (lay) {
      start = Math.max(0, rowAtScroll(vp.scrollTop()) - 12);
      end = Math.min(vis.length, lowerBound(lay.offsets, vp.scrollTop() + vp.height()) + 12);
    } else ({ start, end } = vp.range(vis.length));
    const items: { vi: number; ri: number }[] = [];
    for (let i = start; i < end; i++) items.push({ vi: i, ri: vis[i] });
    return items;
  });

  // Longest line per side, used only to size the unwrapped pane. Track it incrementally so
  // editing one line does not rescan the whole file.
  const [maxL, setMaxL] = createSignal(0);
  const [maxR, setMaxR] = createSignal(0);
  const setMaxCh = (s: Side, n: number) => (s === 0 ? setMaxL(n) : setMaxR(n));
  const scanMaxCh = (s: Side) => {
    let m = 0;
    for (const line of lines(s)) if (line.length > m) m = line.length;
    setMaxCh(s, m);
  };

  // Scroll events emitted by a pane we just synced carry the value we wrote. Keep
  // every written position as an echo until its event arrives, even if other events
  // come first: a late echo must not pull both panes back to a stale position.
  const echoes = new Map<HTMLDivElement, { top: number; left: number }[]>();
  const onScroll = (src: HTMLDivElement, dst: HTMLDivElement) => {
    const pending = echoes.get(src) ?? [];
    const at = pending.findIndex((p) => p.top === src.scrollTop && p.left === src.scrollLeft);
    if (at >= 0) {
      pending.splice(at, 1);
      return;
    }
    if (dst.scrollTop !== src.scrollTop || dst.scrollLeft !== src.scrollLeft) {
      const queued = echoes.get(dst) ?? [];
      queued.push({ top: src.scrollTop, left: src.scrollLeft });
      if (queued.length > 8) queued.shift();
      echoes.set(dst, queued);
      dst.scrollTop = src.scrollTop;
      dst.scrollLeft = src.scrollLeft;
    }
    vp.onScrollTop(src.scrollTop);
  };

  function scrollPanes(top: number) {
    const clamped = Math.max(0, Math.min(top, paneL.scrollHeight - paneL.clientHeight));
    paneL.scrollTop = clamped;
    paneR.scrollTop = clamped;
    vp.setScrollTop(paneL.scrollTop);
  }

  function jumpOverview(event: MouseEvent) {
    if (event.button !== 0 || !visible().length) return;
    const bounds = overview.getBoundingClientRect();
    if (!bounds.height) return;
    const fraction = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height));
    overview.focus({ preventScroll: true });
    scrollPanes(fraction * contentHeight() - vp.height() / 2);
  }

  function overviewKey(event: KeyboardEvent) {
    // The map has no side-specific selection, so consume Ctrl+A instead of forwarding it to a text pane.
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      event.stopPropagation();
      window.getSelection()?.removeAllRanges();
      return;
    }
    let target: number;
    switch (event.key) {
      case "ArrowUp": target = vp.scrollTop() - editorRowHeight(); break;
      case "ArrowDown": target = vp.scrollTop() + editorRowHeight(); break;
      case "PageUp": target = vp.scrollTop() - vp.height(); break;
      case "PageDown": target = vp.scrollTop() + vp.height(); break;
      case "Home": target = 0; break;
      case "End": target = maxScroll(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    scrollPanes(target);
  }

  function scrollToRow(ri: number) {
    const vi = lowerBound(visible(), ri);
    scrollPanes(rowTop(vi) - vp.height() / 3);
  }

  /** "Word Wrap": keeps the topmost visible row in view across the layout change. */
  function toggleWrap() {
    const vis = visible();
    const ri = vis[Math.min(rowAtScroll(paneL.scrollTop), vis.length - 1)] ?? -1;
    setWrap(!wrap());
    queueMicrotask(() => {
      if (ri >= 0) scrollPanes(rowTop(lowerBound(visible(), ri)));
    });
  }

  function goHunk(h: number) {
    const res = result();
    if (!res || h < 0 || h >= res.hunks.length) return;
    setTextSel(null);
    setCur(h);
    setSelRow(res.hunks[h].start);
    scrollToRow(res.hunks[h].start);
  }

  function nextHunk(dir: 1 | -1) {
    const res = result();
    if (!res) return;
    let h = cur();
    if (h < 0) {
      // Start from the current scroll position.
      const vis = visible();
      const vi = rowAtScroll(vp.scrollTop());
      const ri = vis[Math.min(vi, vis.length - 1)] ?? 0;
      h = dir === 1 ? -1 : res.hunks.length;
      for (let i = 0; i < res.hunks.length; i++) {
        if (res.hunks[i].start >= ri) {
          h = dir === 1 ? i - 1 : i;
          break;
        }
      }
    }
    for (let i = h + dir; i >= 0 && i < res.hunks.length; i += dir) {
      if (hunkActive(i)) return goHunk(i);
    }
    if (settings.nextDiffWrap) {
      const n = res.hunks.length;
      for (let k = 0; k < n; k++) {
        const i = dir === 1 ? k : n - 1 - k;
        if (hunkActive(i)) {
          if (settings.nextDiffShowMessage) setMessage("Wrapped around to the " + (dir === 1 ? "first" : "last") + " difference.");
          return goHunk(i);
        }
      }
    }
    if (settings.nextDiffShowMessage) setMessage(dir === 1 ? "No more differences below." : "No more differences above.");
  }

  function snapshot() {
    history.push({ l: L(), r: R(), d: dirty(), b: base, e: edited() });
    if (history.length > 200) history.shift();
    future.length = 0;
  }
  function restore(from: typeof history, to: typeof history) {
    const s = from.pop();
    if (!s) return;
    to.push({ l: L(), r: R(), d: dirty(), b: base, e: edited() });
    applySnapshot(s);
    recompute();
  }
  function applySnapshot(s: (typeof history)[number]) {
    batch(() => {
      setL(s.l);
      setR(s.r);
      if (s.e) setEdited(s.e);
      setMaxL(s.l.reduce((m, l) => Math.max(m, l.length), 0));
      setMaxR(s.r.reduce((m, l) => Math.max(m, l.length), 0));
      setDirty([s.d[0] || s.b[0] !== base[0], s.d[1] || s.b[1] !== base[1]]);
    });
  }
  const undo = () => restore(history, future);
  const redo = () => restore(future, history);

  function markDirty(s: Side) {
    const d = [...dirty()] as [boolean, boolean];
    d[s] = true;
    setDirty(d);
  }

  /** Line index on `side` where content should be inserted for row `ri`. */
  function insertionPoint(side: Side, ri: number): number {
    const rows = result()?.rows ?? [];
    const key = side === 0 ? "l" : "r";
    for (let i = ri; i < rows.length; i++) {
      const v = rows[i][key];
      if (v !== undefined) return v;
    }
    return lines(side).length;
  }

  /** Rows of the line selection, or the caret row. */
  const selRange = (): [number, number] => {
    const r = selRow();
    const a = selAnchor();
    if (r < 0) return [0, -1];
    return a < 0 ? [r, r] : [Math.min(a, r), Math.min(Math.max(a, r), (result()?.rows.length ?? 1) - 1)];
  };
  const hasLineSel = () => selAnchor() >= 0 && selRow() >= 0;
  /** The dragged text selection, unless the row selection was changed since. */
  const dragSel = () => {
    const t = textSel();
    if (!t || selSide() !== t.side || selRow() !== t.focus.ri) return null;
    return selAnchor() === (t.anchor.ri === t.focus.ri ? -1 : t.anchor.ri) ? t : null;
  };
  createEffect(on(result, () => setTextSel(null), { defer: true }));
  const inSel = (ri: number) => {
    const [a, b] = selRange();
    return ri >= a && ri <= b;
  };
  /** Line indices on side `s` covered by the selected rows. */
  function selLines(s: Side): number[] {
    const rows = result()?.rows ?? [];
    const [a, b] = selRange();
    const out: number[] = [];
    for (let i = a; i <= b; i++) {
      const v = rows[i]?.[keyOf(s)];
      if (v !== undefined) out.push(v);
    }
    return out;
  }
  const curHunk = () => (cur() >= 0 ? cur() : result()?.rows[selRow()]?.h ?? -1);

  /** Row a DOM node belongs to, when it is rendered inside one of the two panes. */
  function rowAt(node: Node | null): { side: Side; ri: number } | null {
    const el = node instanceof Element ? node : (node?.parentElement ?? null);
    const row = el?.closest<HTMLElement>(".trow");
    const pane = row?.closest<HTMLElement>(".tpane");
    const ri = Number(row?.dataset.ri);
    if (!row || !pane || (pane !== paneL && pane !== paneR) || !Number.isFinite(ri)) return null;
    return { side: pane === paneL ? 0 : 1, ri };
  }

  /**
   * Text selected with the mouse also selects the lines it touches, so the gutter
   * arrows and Copy to Left/Right act on that selection instead of the whole
   * difference section. A selection crossing the divider has no side to copy from.
   */
  function trackTextSelection() {
    // Every tab keeps this listener registered, so ignore events for other views.
    if (!props.active) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    // Bail before walking the DOM for selections outside this view (e.g. in a text input).
    if (!paneL?.contains(range.startContainer) && !paneR?.contains(range.startContainer)) return;
    const start = rowAt(range.startContainer);
    const end = rowAt(range.endContainer);
    if (!start || !end || start.side !== end.side) return;
    const [a, b] = start.ri <= end.ri ? [start.ri, end.ri] : [end.ri, start.ri];
    if (selSide() === start.side && selAnchor() === a && selRow() === b) return;
    batch(() => {
      setSelSide(start.side);
      setSelAnchor(a);
      setSelRow(b);
      setCur(result()?.rows[b]?.h ?? -1);
    });
  }

  /** Character offset in a row's line at the pointer position, so edits start where the user clicked. */
  function caretOffsetAt(e: MouseEvent, rowEl: HTMLElement, s: Side, li: number | undefined): number | undefined {
    const tx = rowEl.querySelector(".tx");
    const range = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (!tx || !range || !tx.contains(range.startContainer)) return undefined;
    let acc = 0;
    let off: number | undefined;
    const walker = document.createTreeWalker(tx, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n === range.startContainer) {
        off = acc + range.startOffset;
        break;
      }
      acc += n.textContent?.length ?? 0;
    }
    if (off === undefined) return undefined;
    const text = li !== undefined ? lines(s)[li] ?? "" : "";
    // Wrapped segments render tabs expanded to spaces; map back to the raw line.
    if (wrap() && text.includes("\t")) {
      const { expOfOrig } = expandTabs(text, settings.tabSize || 4);
      let i = 0;
      while (i < text.length && expOfOrig![i + 1] <= off) i++;
      return i;
    }
    return Math.min(off, text.length);
  }

  /** Typing with a caret line starts editing it right away, inserting the character at the click point. */
  function typeToEdit(e: KeyboardEvent) {
    if (!props.active || e.defaultPrevented || e.isComposing || editing()) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
    // A user-defined plain-key shortcut still wins over type-to-edit.
    if (dispatchKey(e, tab().id)) return;
    const t = e.target as HTMLElement | null;
    // Keep native keyboard behavior for controls; Space on a toolbar button must not edit the caret line.
    if (t?.closest("input, textarea, select, button, a, [contenteditable], [role='button']")) return;
    if (document.querySelector(".modal-backdrop, .ctx-menu")) return;
    const s = selSide();
    const ri = selRow();
    const row = result()?.rows[ri];
    if (!row || hasLineSel() || readOnly(s)) return;
    const li = row[keyOf(s)];
    const text = li !== undefined ? lines(s)[li] ?? "" : "";
    const hint = caretHint && caretHint.ri === ri && caretHint.side === s ? caretHint : null;
    const at = Math.min(hint?.offset ?? text.length, text.length);
    e.preventDefault();
    const initial = text.slice(0, at) + e.key + text.slice(at);
    setEditing({ ri, side: s, initial, caret: at + 1 });
    scheduleLive(initial);
  }

  /** Replaces a side's lines, keeping manual alignment points in place. */
  function editLines(s: Side, next: string[]) {
    const prev = lines(s);
    let a = 0;
    while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
    let e = 0;
    while (e < prev.length - a && e < next.length - a && prev[prev.length - 1 - e] === next[next.length - 1 - e]) e++;
    if (cuts().length) {
      const delEnd = prev.length - e;
      const delta = next.length - prev.length;
      const k = keyOf(s);
      setCuts(cuts().map((c) => ({ ...c, [k]: c[k] <= a ? c[k] : c[k] >= delEnd ? c[k] + delta : a })));
    }
    // Only the changed middle can grow the maximum; it can shrink only when a longest
    // line was replaced. Keep the old maximum when that did not happen, and otherwise
    // scan the unchanged prefix/suffix to find the new one — no full-file pass per edit.
    const current = (s === 0 ? maxL : maxR)();
    let removedLongest = false;
    for (let i = a; i < prev.length - e; i++) if (prev[i].length === current) removedLongest = true;
    let m = removedLongest ? 0 : current;
    for (let i = 0; i < a; i++) if (prev[i].length > m) m = prev[i].length;
    for (let i = next.length - e; i < next.length; i++) if (next[i].length > m) m = next[i].length;
    for (let i = a; i < next.length - e; i++) if (next[i].length > m) m = next[i].length;
    setMaxCh(s, m);
    setLines(s, next);
    markDirty(s);
    trackEdit(s, prev, next, a, e);
  }
  /**
   * Marks the changed lines [a, next.length - e) as edited (only those that differ when the line count is
   * unchanged) and moves the edit flags and bookmarks of later lines.
   */
  function trackEdit(s: Side, prev: readonly string[], next: readonly string[], a: number, e: number) {
    const delEnd = prev.length - e;
    const mid = next.length - e - a;
    const shift = next.length - prev.length;
    const flags = edited()[s];
    const midFlags = Array.from({ length: Math.max(0, mid) }, (_, i) => (shift === 0 ? next[a + i] !== prev[a + i] || !!flags[a + i] : true));
    const nextFlags = [...flags.slice(0, a), ...midFlags, ...flags.slice(delEnd)];
    setEdited(s === 0 ? [nextFlags, edited()[1]] : [edited()[0], nextFlags]);
    if (!bookmarks().size) return;
    setBookmarks(new Set([...bookmarks()].flatMap((b) => {
      const [bs, bl] = b.split(":").map(Number);
      if (bs !== s || bl < a) return [b];
      if (bl >= delEnd) return [`${bs}:${bl + shift}`];
      return bl < a + mid ? [b] : [];
    })));
  }
  const clearEdited = (s: Side) => setEdited(s === 0 ? [[], edited()[1]] : [edited()[0], []]);

  /** Copies rows `a..b` (inclusive) from the other side to side `to`. */
  function copyRows(to: Side, a: number, b: number) {
    const res = result();
    if (!res || a < 0 || b < a) return setMessage("Select a difference first.");
    if (readOnly(to)) return setMessage("Target side is read-only.");
    const from = other(to);
    const src: string[] = [];
    const dstIdx: number[] = [];
    for (let i = a; i <= b; i++) {
      const row = res.rows[i];
      if (row[keyOf(from)] !== undefined) src.push(lines(from)[row[keyOf(from)]!]);
      if (row[keyOf(to)] !== undefined) dstIdx.push(row[keyOf(to)]!);
    }
    if (!src.length && !dstIdx.length) return;
    snapshot();
    const dst = [...lines(to)];
    if (dstIdx.length) dst.splice(dstIdx[0], dstIdx[dstIdx.length - 1] - dstIdx[0] + 1, ...src);
    else dst.splice(insertionPoint(to, b + 1), 0, ...src);
    editLines(to, dst);
    recompute(true);
  }

  /** "Copy to Left/Right": the dragged text, else the selected lines, else the current difference section. */
  function copyHunk(to: Side) {
    const t = dragSel();
    if (t && t.side !== to) return copySelection(to, t);
    if (hasLineSel()) return copyRows(to, ...selRange());
    const res = result();
    const h = curHunk();
    if (!res || h < 0) return setMessage("Select a difference first.");
    copyRows(to, res.hunks[h].start, res.hunks[h].end - 1);
  }

  /**
   * Endpoints and text of a dragged selection. A selection starting at the end of a non-empty line or
   * ending at its start leaves that line out; rows without a line on the selected side are covered whole.
   */
  function dragSource(t: TextSel): { a: TextPos; b: TextPos; text: string[] } | null {
    const rows = result()?.rows;
    if (!rows) return null;
    const k = keyOf(t.side);
    const src = lines(t.side);
    const lineAt = (ri: number) => (rows[ri]?.[k] === undefined ? undefined : src[rows[ri][k]!] ?? "");
    let [a, b] = ordered(t);
    // Empty lines count as selected when the drag starts or ends on them.
    if (a.ri < b.ri && lineAt(a.ri) && a.col >= lineAt(a.ri)!.length) a = { ri: a.ri + 1, col: 0 };
    if (a.ri < b.ri && lineAt(b.ri) && b.col === 0) b = { ri: b.ri - 1, col: Infinity };
    if (a.ri > b.ri || (a.ri === b.ri && lineAt(a.ri) !== undefined && a.col >= Math.min(b.col, lineAt(a.ri)!.length))) return null;
    const text: string[] = [];
    for (let i = a.ri; i <= b.ri; i++) {
      const line = lineAt(i);
      if (line !== undefined) text.push(line.slice(i === a.ri ? a.col : 0, i === b.ri ? b.col : line.length));
    }
    return { a, b, text };
  }

  /**
   * Copies dragged text to side `to`: the other side's text of the covered rows is replaced, keeping
   * its part before the selection start and after the selection end on partially selected lines.
   */
  function copySelection(to: Side, t: TextSel) {
    const res = result();
    const sel = dragSource(t);
    if (!res || !sel) return setMessage("Select some text first.");
    if (readOnly(to)) return setMessage("Target side is read-only.");
    const { a, b, text } = sel;
    const [sk, dk] = [keyOf(t.side), keyOf(to)];
    const [src, dst] = [lines(t.side), [...lines(to)]];
    const dstIdx: number[] = [];
    for (let i = a.ri; i <= b.ri; i++) if (res.rows[i][dk] !== undefined) dstIdx.push(res.rows[i][dk]!);
    const opts = { ignoreCase: rules().ignoreCase, ignoreEmbeddedWs: rules().ignoreEmbeddedWs };
    const [ra, rb] = [res.rows[a.ri], res.rows[b.ri]];
    let start = 0;
    let prefix = "";
    let suffix = "";
    if (ra[sk] !== undefined && ra[dk] !== undefined) {
      start = mapOffset(src[ra[sk]!], dst[ra[dk]!], a.col, "start", opts);
      prefix = dst[ra[dk]!].slice(0, start);
    }
    if (rb[sk] !== undefined && rb[dk] !== undefined) {
      const end = mapOffset(src[rb[sk]!], dst[rb[dk]!], b.col, "end", opts);
      suffix = dst[rb[dk]!].slice(a.ri === b.ri ? Math.max(end, start) : end);
    }
    const next = [...text];
    if (next.length) {
      next[0] = prefix + next[0];
      next[next.length - 1] += suffix;
    }
    snapshot();
    if (dstIdx.length) dst.splice(dstIdx[0], dstIdx[dstIdx.length - 1] - dstIdx[0] + 1, ...next);
    else dst.splice(insertionPoint(to, b.ri + 1), 0, ...next);
    editLines(to, dst);
    setTextSel(null);
    recompute(true);
  }

  /** "Copy Line to Left/Right": the selected lines, or else the caret line. */
  const copyLine = (to: Side) => (selRow() < 0 ? setMessage("Select a line first.") : copyRows(to, ...selRange()));

  /** Gutter arrow: copies a whole difference section. */
  function gutterCopy(h: number, to: Side) {
    const hk = result()?.hunks[h];
    if (!hk) return;
    batch(() => {
      setSelAnchor(-1);
      setCur(h);
      setSelRow(hk.start);
      setSelSide(other(to));
    });
    copyRows(to, hk.start, hk.end - 1);
  }

  /** Ends in-place editing, keeping the text; returns whether the side changed (and is being recompared). */
  function commitEdit(text: string): boolean {
    const ed = editing();
    setEditing(null);
    clearTimeout(liveTimer);
    const lv = live;
    live = null;
    const res = result();
    if (!ed || !res) return false;
    const row = res.rows[ed.ri];
    const key = ed.side === 0 ? "l" : "r";
    if (lv && lv.side === ed.side && row[key] === lv.line && !/[\r\n]/.test(text)) {
      // Typing already applied the line (live preview): keep its undo entry, or drop it when the
      // line ends up unchanged.
      if (text === lv.orig) {
        dropLiveSnapshot();
        return false;
      }
      if (lines(ed.side)[lv.line] !== text) {
        const arr = [...lines(ed.side)];
        arr[lv.line] = text;
        editLines(ed.side, arr);
      }
      recompute(true);
      return true;
    }
    if (lv) dropLiveSnapshot();
    const arr = [...lines(ed.side)];
    const newLines = text.split(/\r\n|\n|\r/);
    snapshot();
    if (row[key] !== undefined) {
      if (arr[row[key]!] === text) return void history.pop(), false;
      arr.splice(row[key]!, 1, ...newLines);
    } else arr.splice(insertionPoint(ed.side, ed.ri), 0, ...newLines);
    editLines(ed.side, arr);
    recompute(true);
    return true;
  }

  /**
   * Live preview of the line being edited: typing replaces the line and recompares after a short pause,
   * so the diff colours follow the edit. One undo entry covers the whole edit; Escape reverts it.
   */
  let live: { side: Side; line: number; orig: string } | null = null;
  let liveTimer: number | undefined;
  /** The open line editor, so a recompare can carry its text and cursor to the line's new row. */
  let editInput: HTMLInputElement | undefined;
  /** Set while a recompare moves the editor to another row: the old input's blur is not a commit. */
  let movingEditor = false;
  onCleanup(() => clearTimeout(liveTimer));

  function scheduleLive(text: string) {
    clearTimeout(liveTimer);
    liveTimer = window.setTimeout(() => applyLive(text), 150);
  }
  function applyLive(text: string) {
    const ed = editing();
    if (!ed) return;
    const line = result()?.rows[ed.ri]?.[keyOf(ed.side)];
    // A gap row has no line to replace; it is inserted when the edit ends.
    if (line === undefined || /[\r\n]/.test(text)) return;
    if (live && (live.side !== ed.side || live.line !== line)) return;
    const cur = lines(ed.side)[line] ?? "";
    if (cur === text) return;
    if (!live) {
      live = { side: ed.side, line, orig: cur };
      snapshot();
    }
    const arr = [...lines(ed.side)];
    arr[line] = text;
    editLines(ed.side, arr);
    recompute(true);
  }
  /** Reverts a live-previewed edit to the state before it, without a redo entry. */
  function dropLiveSnapshot() {
    const s = history.pop();
    if (s) applySnapshot(s);
    recompute(true);
  }
  /** Escape in the line editor: closes it and puts back the line as it was before the edit. */
  function cancelEdit() {
    clearTimeout(liveTimer);
    const lv = live;
    live = null;
    setEditing(null);
    if (lv) dropLiveSnapshot();
  }
  /** Sets a new comparison result, moving an open line editor to the row that now shows its line. */
  function setResultKeepingEditor(res: DiffResult) {
    const ed = editing();
    const line = ed ? result()?.rows[ed.ri]?.[keyOf(ed.side)] : undefined;
    if (!ed || line === undefined) return void setResult(res);
    const ri = res.rows.findIndex((r) => r[keyOf(ed.side)] === line);
    if (ri < 0) {
      setResult(res);
      return void setEditing(null);
    }
    if (ri === ed.ri) return void setResult(res);
    const input = editInput;
    movingEditor = true;
    try {
      batch(() => {
        setResult(res);
        setSelRow(ri);
        setEditing({ ri, side: ed.side, initial: input?.value ?? ed.initial, caret: input?.selectionStart ?? ed.caret });
      });
    } finally {
      movingEditor = false;
    }
  }

  /** Whether a key pressed in the line editor is an app shortcut rather than text editing. */
  const isShortcut = (e: KeyboardEvent) =>
    /^F\d+$/.test(e.key) || ((e.ctrlKey || e.metaKey || e.altKey) && !LINE_EDIT_KEYS.has(e.key.toLowerCase()));

  /** Line to open in the editor once the comparison that follows an edit arrives (rows may realign). */
  let pendingEdit: { side: Side; line: number; caret: number } | null = null;

  /** Selects the row showing a side's line and opens it in the editor; false if that line is not shown. */
  function editLine(side: Side, line: number, caret: number): boolean {
    const key = side === 0 ? "l" : "r";
    const ri = result()?.rows.findIndex((r) => r[key] === line) ?? -1;
    if (ri < 0 || !visible().includes(ri)) return false;
    selectRow(ri, side);
    setEditing({ ri, side, caret });
    return true;
  }

  /** Up/Down while editing: keeps the line and edits the line above or below at the same column. */
  function editNeighbour(dir: 1 | -1, input: HTMLInputElement) {
    const ed = editing();
    if (!ed) return;
    const line = result()?.rows[ed.ri]?.[ed.side === 0 ? "l" : "r"];
    const caret = input.selectionStart ?? input.value.length;
    const changed = commitEdit(input.value);
    // A gap row has no line number: after keeping its text, just move the selection.
    if (line === undefined) return moveSel(dir);
    const target = line + dir;
    if (target < 0 || target >= lines(ed.side).length) return;
    if (changed) pendingEdit = { side: ed.side, line: target, caret };
    else editLine(ed.side, target, caret);
  }

  createEffect(
    on(result, () => {
      const p = pendingEdit;
      pendingEdit = null;
      if (p) editLine(p.side, p.line, p.caret);
    }, { defer: true }),
  );

  /** Deletes the selected lines (or the caret line) on the selected side. */
  function deleteLine() {
    const s = selSide();
    const ls = selLines(s);
    if (!ls.length || readOnly(s)) return;
    snapshot();
    const arr = [...lines(s)];
    arr.splice(ls[0], ls[ls.length - 1] - ls[0] + 1);
    editLines(s, arr);
    setSelAnchor(-1);
    recompute(true);
  }

  function insertLine(before = false) {
    const ri = selRow();
    const s = selSide();
    if (ri < 0 || readOnly(s)) return;
    const row = result()?.rows[ri];
    const key = s === 0 ? "l" : "r";
    snapshot();
    const arr = [...lines(s)];
    const at = row && row[key] !== undefined ? row[key]! + (before ? 0 : 1) : insertionPoint(s, ri);
    arr.splice(at, 0, "");
    editLines(s, arr);
    recompute(true);
  }

  function setSidePath(s: Side, p: string, title: string | null = null) {
    const paths = [...tab().paths];
    paths[s] = p;
    const titles = [...(tab().titles ?? [])];
    titles[s] = title;
    updateTab(tab().id, { paths, titles });
  }

  async function saveSide(s: Side, explicit?: string): Promise<boolean> {
    let path = explicit ?? (s === 1 && tab().saveTarget ? tab().saveTarget! : tab().paths[s]);
    if (!path) {
      const p = await saveDialog({});
      if (!p) return false;
      path = p;
      setSidePath(s, p);
    }
    const m = meta()[s];
    const savedLines = lines(s);
    try {
      await convertOnSave(format(), {
        path,
        lines: savedLines,
        encoding: m?.encoding ?? "UTF-8",
        bom: m?.bom ?? false,
        eol: m?.eol === "Mixed" ? "LF" : m?.eol ?? "LF",
        finalNewline: m?.finalNewline ?? true,
        backup: backup() && !tab().noBackups,
        backupKind: settings.backupKind,
        backupDir: settings.backupDir || null,
      });
      const d = [...dirty()] as [boolean, boolean];
      d[s] = lines(s) !== savedLines;
      setDirty(d);
      if (!d[s]) clearEdited(s);
      newBase(s);
      setMessage(`Saved ${path}`);
      if (path === tab().paths[s]) recompute(true);
      return true;
    } catch (e) {
      setMessage(`Save failed: ${errText(e)}`);
      return false;
    }
  }

  /** "Save File As…": saves one side under a new name and keeps editing that file. */
  async function saveAs(s: Side) {
    const p = await saveDialog({ defaultPath: tab().paths[s] || undefined });
    if (!p) return;
    if (await saveSide(s, p)) {
      setSidePath(s, p);
      recompute(true);
      void persistSession(tab());
    }
  }

  async function saveAll() {
    if (dirty()[0]) await saveSide(0);
    if (dirty()[1]) await saveSide(1);
  }

  async function changePath(s: Side, p: string) {
    if (dirty()[s] && !(await ask("Discard unsaved changes on this side?", { kind: "warning" }))) return;
    setSidePath(s, p);
    await loadSide(s, p);
    setCur(-1);
    recompute(true);
    void persistSession(tab());
  }

  /** Reloads the sides after an encoding change, unless one has unsaved edits. */
  async function reloadEncodings() {
    if (dirty()[0] || dirty()[1]) return setMessage("Save or reload the files to read them with the new encoding.");
    await Promise.all([loadSide(0, tab().paths[0] ?? ""), loadSide(1, tab().paths[1] ?? "")]);
    recompute(true);
  }

  async function reload() {
    if ((dirty()[0] || dirty()[1]) && !(await ask("Reload from disk and discard unsaved changes?", { kind: "warning" }))) return;
    await Promise.all([loadSide(0, tab().paths[0] ?? ""), loadSide(1, tab().paths[1] ?? "")]);
    recompute(true);
  }

  function swap() {
    batch(() => {
      const l = L(),
        r = R();
      setL(r);
      setR(l);
      const ml = maxL(), mr = maxR();
      setMaxL(mr);
      setMaxR(ml);
      setMeta([meta()[1], meta()[0]]);
      setDirty([dirty()[1], dirty()[0]]);
      base = [base[1], base[0]];
      setErrors([errors()[1], errors()[0]]);
      setCuts(cuts().map((c) => ({ l: c.r, r: c.l })));
      setAlignFrom(null);
      updateTab(tab().id, { paths: [tab().paths[1] ?? "", tab().paths[0] ?? ""], titles: [tab().titles?.[1] ?? null, tab().titles?.[0] ?? null] });
    });
    recompute(true);
  }

  function selectRow(ri: number, side: Side = selSide(), extend = false) {
    batch(() => {
      setTextSel(null);
      if (!extend) setSelAnchor(-1);
      else if (selAnchor() < 0) setSelAnchor(selRow());
      setSelRow(ri);
      setSelSide(side);
      setCur(result()?.rows[ri]?.h ?? -1);
    });
    if (!visible().includes(ri)) setFilter("all");
    const vi = lowerBound(visible(), ri);
    const top = rowTop(vi);
    if (top < paneL.scrollTop || top > paneL.scrollTop + vp.height() - rowHeight(vi) - editorRowHeight()) scrollToRow(ri);
  }

  /** Up/Down (Shift extends the line selection). */
  function moveSel(dir: 1 | -1, extend = false) {
    const vis = visible();
    if (!vis.length) return;
    const vi = selRow() < 0 ? (dir === 1 ? -1 : vis.length) : lowerBound(vis, selRow());
    const n = Math.max(0, Math.min(vis.length - 1, vi + dir));
    selectRow(vis[n], selSide(), extend);
  }

  /** Moves to the next/previous line that exists on the current side (skipping gaps). */
  function nextExisting(dir: 1 | -1) {
    const rows = result()?.rows ?? [];
    const key = selSide() === 0 ? "l" : "r";
    const vis = visible();
    let vi = lowerBound(vis, Math.max(selRow(), 0));
    if (selRow() < 0) vi = dir === 1 ? -1 : vis.length;
    for (vi += dir; vi >= 0 && vi < vis.length; vi += dir) {
      if (rows[vis[vi]][key] !== undefined) return selectRow(vis[vi]);
    }
  }

  /** Whether a line contains the find text (or matches the regular expression); a message when invalid. */
  function findMatcher(): ((t: string) => boolean) | string {
    const pat = searchPattern(findQuery(), findCase(), findRegex());
    if (typeof pat === "string") return pat;
    return (t: string) => {
      pat.lastIndex = 0;
      return pat.test(t);
    };
  }
  function find(dir: 1 | -1) {
    const q = findQuery();
    const res = result();
    if (!q || !res) return setFindOpen(true);
    const matcher = findMatcher();
    if (typeof matcher === "string") return setMessage(matcher);
    const n = res.rows.length;
    // Search order: left then right within a row.
    const pos = selRow() < 0 ? (dir === 1 ? -1 : n) : selRow();
    const sides: Side[] = dir === 1 ? [0, 1] : [1, 0];
    const startSideIdx = selRow() < 0 ? -1 : sides.indexOf(selSide());
    for (let step = 0; step <= n; step++) {
      const ri = ((pos + dir * step) % n + n) % n;
      for (let si = 0; si < 2; si++) {
        if (step === 0 && si <= startSideIdx) continue;
        const side = sides[si];
        const idx = res.rows[ri][side === 0 ? "l" : "r"];
        if (idx !== undefined && matcher(lines(side)[idx] ?? "")) {
          setMessage("");
          return selectRow(ri, side);
        }
      }
    }
    setMessage(`“${q}” not found.`);
  }

  /** Replacement text: `$1`… refer to groups of a regular expression; plain text is taken literally. */
  const replaceWith = () => (findRegex() ? replaceText() : replaceText().replaceAll("$", "$$$$"));
  /** Replace: replaces the matches on the current line of the selected side, then finds the next one. */
  function replaceCurrent() {
    const s = selSide();
    const li = result()?.rows[selRow()]?.[keyOf(s)];
    const pat = searchPattern(findQuery(), findCase(), findRegex());
    if (typeof pat === "string") return setMessage(pat);
    if (!findQuery()) return;
    if (li === undefined || readOnly(s)) return find(1);
    const line = lines(s)[li] ?? "";
    const next = line.replace(pat, replaceWith());
    if (next !== line) {
      snapshot();
      const arr = [...lines(s)];
      arr[li] = next;
      editLines(s, arr);
      recompute(true);
    }
    find(1);
  }

  /** Replace All: every match on the selected side. */
  function replaceAll() {
    const pat = searchPattern(findQuery(), findCase(), findRegex());
    if (typeof pat === "string") return setMessage(pat);
    if (!findQuery()) return;
    const s = selSide();
    if (readOnly(s)) return setMessage("This side is read-only.");
    const count = lines(s).reduce((n, l) => n + (l.match(pat)?.length ?? 0), 0);
    if (!count) return setMessage(`“${findQuery()}” not found.`);
    snapshot();
    editLines(s, lines(s).map((l) => l.replace(pat, replaceWith())));
    recompute(true);
    setMessage(`Replaced ${count} match${count === 1 ? "" : "es"} on the ${s === 0 ? "left" : "right"} side.`);
  }

  /** Bookmark key of the caret line on the selected side. */
  const caretMark = (): string | null => {
    const li = result()?.rows[selRow()]?.[keyOf(selSide())];
    return li === undefined ? null : `${selSide()}:${li}`;
  };
  function toggleBookmark() {
    const k = caretMark();
    if (!k) return setMessage("Select a line to bookmark.");
    const next = new Set(bookmarks());
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setBookmarks(next);
  }
  const rowMarked = (ri: number) => {
    const row = result()?.rows[ri];
    const b = bookmarks();
    return !!row && ((row.l !== undefined && b.has(`0:${row.l}`)) || (row.r !== undefined && b.has(`1:${row.r}`)));
  };
  const rowEdited = (ri: number) => {
    const row = result()?.rows[ri];
    const [el, er] = edited();
    return !!row && ((row.l !== undefined && !!el[row.l]) || (row.r !== undefined && !!er[row.r]));
  };
  /** Moves to the next/previous row passing `test`, wrapping around; `what` names it in messages. */
  function goRow(dir: 1 | -1, test: (ri: number) => boolean, what: string) {
    const n = result()?.rows.length ?? 0;
    if (!n) return;
    const before = dir === 1 ? -1 : n;
    const from = selRow() < 0 ? before : selRow();
    const k = Array.from({ length: n }, (_, i) => i + 1).find((step) => test((((from + dir * step) % n) + n) % n));
    if (k === undefined) return setMessage(`No ${what}s.`);
    const ri = (((from + dir * k) % n) + n) % n;
    const wrapped = dir === 1 ? ri <= from : ri >= from;
    setMessage(wrapped ? `Wrapped around to the ${dir === 1 ? "first" : "last"} ${what}.` : "");
    selectRow(ri, selSide());
  }
  async function goToBookmark() {
    const list = [...bookmarks()].map((b) => b.split(":").map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (!list.length) return setMessage("There are no bookmarks.");
    const names = list.map(([bs, bl]) => `${bs === 0 ? "L" : "R"}${bl + 1}`);
    const v = await promptText("Go To Bookmark", `Bookmark (${names.join(", ")}):`, names[0]);
    const pick = names.indexOf((v ?? "").trim().toUpperCase());
    if (pick < 0) return;
    const [bs, bl] = list[pick];
    const ri = result()?.rows.findIndex((r) => r[keyOf(bs as Side)] === bl) ?? -1;
    if (ri >= 0) selectRow(ri, bs as Side);
  }

  async function goToLine() {
    const side = selSide();
    const v = await promptText("Go To", `Line number (${side === 0 ? "left" : "right"} side):`);
    const n = Number.parseInt(v ?? "", 10);
    if (!Number.isFinite(n)) return;
    const key = side === 0 ? "l" : "r";
    const ri = result()?.rows.findIndex((r) => r[key] === n - 1) ?? -1;
    if (ri >= 0) selectRow(ri);
    else setMessage(`Line ${n} does not exist.`);
  }

  async function openFile() {
    const p = await openDialog({ multiple: false, directory: false });
    if (typeof p === "string") await changePath(selSide(), p);
  }

  const saveSession = () => saveNamedSession(tab(), setMessage);

  const anyDirty = () => dirty()[0] || dirty()[1];
  const hasSel = () => selRow() >= 0;
  /** Mouse-selected text inside the active pane, or else the selected lines of that side. */
  function selectionText(): string {
    // Rows scrolled out of view are re-rendered, so a long drag is read from the tracked selection.
    const native = window.getSelection();
    const drag = dragSel();
    const inPanes = !!native?.anchorNode && (paneL.contains(native.anchorNode) || paneR.contains(native.anchorNode));
    if (drag && (!native?.toString() || inPanes)) return dragSource(drag)?.text.join("\n") ?? "";
    const s = selSide();
    const pane = s === 0 ? paneL : paneR;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const range = sel.getRangeAt(0);
      // A document-wide selection (e.g. Ctrl+A on the overview map) must not hijack Copy.
      if (pane.contains(range.commonAncestorContainer)) {
        const text = sel.toString();
        if (text) return text;
      }
    }
    return selLines(s).map((i) => lines(s)[i] ?? "").join("\n");
  }
  async function copyText() {
    const text = selectionText();
    if (!text) return;
    try {
      await clipWrite(text);
    } catch (err) {
      setMessage(`Clipboard unavailable: ${errText(err)}`);
    }
  }
  async function readClipboard(): Promise<string | null> {
    try {
      return await clipRead();
    } catch (err) {
      setMessage(`Clipboard unavailable: ${errText(err)}`);
      return null;
    }
  }
  async function cutLines() {
    if (readOnly(selSide()) || !selLines(selSide()).length) return;
    await copyText();
    deleteLine();
  }
  /** Pastes clipboard lines over the line selection, or before the caret line. */
  async function paste() {
    const s = selSide();
    if (readOnly(s)) return;
    const t = await readClipboard();
    if (!t) return;
    const ins = splitLines(t);
    const ls = hasLineSel() ? selLines(s) : [];
    const arr = [...lines(s)];
    snapshot();
    if (ls.length) arr.splice(ls[0], ls[ls.length - 1] - ls[0] + 1, ...ins);
    else arr.splice(selRow() >= 0 ? insertionPoint(s, selRow()) : arr.length, 0, ...ins);
    editLines(s, arr);
    setSelAnchor(-1);
    recompute(true);
  }

  /** Increase/Decrease Indent of the selected lines. */
  function indent(dir: 1 | -1) {
    const s = selSide();
    const ls = selLines(s);
    if (readOnly(s) || !ls.length) return;
    const arr = [...lines(s)];
    const tabW = format()?.tabSize || settings.tabSize || DEFAULT_TAB;
    // The format's "insert spaces" choice wins; otherwise follow the file's existing indentation.
    const useTabs = format()?.insertSpaces === undefined ? arr.some((x) => x.startsWith("\t")) : !format()!.insertSpaces;
    const unit = useTabs ? "\t" : " ".repeat(tabW);
    let changed = false;
    for (const i of ls) {
      const before = arr[i];
      if (dir > 0) arr[i] = before ? unit + before : before;
      else if (before.startsWith("\t")) arr[i] = before.slice(1);
      else arr[i] = before.slice(Math.min(/^ */.exec(before)![0].length, tabW));
      changed ||= arr[i] !== before;
    }
    if (!changed) return;
    snapshot();
    editLines(s, arr);
    recompute(true);
  }

  const sideLineCount = (s: Side) => (s === 0 ? L() : R()).length;

  /**
   * "Select All": selects every line of the focused side, including lines hidden
   * by a filter, by selecting the whole line range on that side.
   */
  function selectAll() {
    const side = paneFocus.focused();
    const count = sideLineCount(side);
    if (!count) return;
    batch(() => {
      setSelSide(side);
      setSelAnchor(0);
      setSelRow((result()?.rows.length ?? 1) - 1);
      setCur(-1);
      setFilter("all");
    });
    // Copy uses the line selection; never leave a document-wide DOM selection behind.
    window.getSelection()?.removeAllRanges();
  }

  /** "Select Section": selects every row of the current difference section. */
  function selectSection() {
    const res = result();
    const h = curHunk();
    if (!res || h < 0) return;
    const hk = res.hunks[h];
    batch(() => {
      setTextSel(null);
      setCur(h);
      setSelAnchor(hk.start);
      setSelRow(hk.end - 1);
    });
  }

  /** Opens the selection and the clipboard side by side in a new Text Compare. */
  async function compareToClipboard() {
    const sel = selectionText();
    if (!sel) return;
    const clip = await readClipboard();
    if (clip === null) return;
    openTab({ kind: "text", paths: ["", ""], titles: ["Selection", "Clipboard"], options: { content: [splitLines(sel), splitLines(clip)] } });
  }

  /** "Open Clipboard": replaces the selected side with the clipboard text. */
  async function openClipboard() {
    const s = selSide();
    if (dirty()[s] && !(await ask("Discard unsaved changes on this side?", { kind: "warning" }))) return;
    const t = await readClipboard();
    if (t === null) return;
    setSidePath(s, "", "Clipboard");
    await loadSide(s, "", splitLines(t));
    setCur(-1);
    recompute(true);
  }

  /** "Align With…": the first use marks a line, the second (on the other side) aligns the two lines. */
  function alignWith() {
    const s = selSide();
    const line = result()?.rows[selRow()]?.[keyOf(s)];
    const from = alignFrom();
    if (from && from.side !== s && line !== undefined) return completeAlign(from, { side: s, line });
    if (line === undefined) return setMessage("Select a line to align.");
    setAlignFrom({ side: s, line });
    setMessage(`Align With: click the ${s === 0 ? "right" : "left"} line to align with ${s === 0 ? "left" : "right"} line ${line + 1} (Esc cancels).`);
  }
  function addCuts(a: Cut, b: Cut) {
    const keep = cuts().filter((c) => (c.l <= a.l && c.r <= a.r) || (c.l >= b.l && c.r >= b.r));
    setCuts([...keep, a, b]);
    recompute(true);
  }
  function completeAlign(a: { side: Side; line: number }, b: { side: Side; line: number }) {
    const [l, r] = a.side === 0 ? [a.line, b.line] : [b.line, a.line];
    setAlignFrom(null);
    setSelAnchor(-1);
    addCuts({ l, r }, { l: l + 1, r: r + 1 });
    setMessage(`Aligned left line ${l + 1} with right line ${r + 1}.`);
  }
  /** "Isolate": realigns so the selected lines are by themselves. */
  function isolate() {
    const s = selSide();
    const ls = selLines(s);
    if (!ls.length) return;
    const o = insertionPoint(other(s), selRange()[0]);
    const [a, b] = [ls[0], ls[ls.length - 1] + 1];
    setSelAnchor(-1);
    if (s === 0) addCuts({ l: a, r: o }, { l: b, r: o });
    else addCuts({ l: o, r: a }, { l: o, r: b });
  }

  /** Difference sections touched by the selection. */
  function selHunks(): number[] {
    const res = result();
    if (!res) return [];
    if (!hasLineSel()) return curHunk() >= 0 ? [curHunk()] : [];
    const [a, b] = selRange();
    const hs = new Set<number>();
    for (let i = a; i <= b; i++) if (res.rows[i]?.h !== undefined) hs.add(res.rows[i].h!);
    return [...hs];
  }
  const selIgnored = () => {
    const hs = selHunks();
    return hs.length > 0 && hs.every((h) => !!result()?.hunks[h]?.ignored);
  };
  /** "Ignored": treats the selected difference sections as unimportant (or restores them). */
  function toggleIgnored() {
    const res = result();
    const hs = selHunks();
    if (!res || !hs.length) return;
    const on = !selIgnored();
    const ig = new Set(ignoredKeys());
    for (const h of hs) {
      const k = hunkKey(res, h, L(), R());
      if (on) ig.add(k);
      else ig.delete(k);
    }
    setIgnoredKeys(ig);
    recompute(true);
  }

  /** "Replacement…", prefilled with the first differing text of the current section. */
  function replacement() {
    const res = result();
    const h = curHunk();
    let [from, to] = ["", ""];
    if (res && h >= 0) {
      for (let i = res.hunks[h].start; i < res.hunks[h].end && !from; i++) {
        const row = res.rows[i];
        if (row.l === undefined || row.r === undefined) continue;
        const [ls, rs] = [row.ls?.[0], row.rs?.[0]];
        if (ls) from = L()[row.l].slice(ls[0], ls[1]);
        if (rs) to = R()[row.r].slice(rs[0], rs[1]);
      }
    }
    setReplacing({ from, to });
  }

  /** User-defined Open With applications (%1 / %2 = left / right file, %F = both). */
  function runOpenWith(command: string) {
    const [p1, p2] = [tab().paths[0] ?? "", tab().paths[1] ?? ""];
    const files = [p1, p2].filter(Boolean);
    const words = shellWords(command).flatMap((w) => (w === "%F" ? files : [w.replaceAll("%1", p1).replaceAll("%2", p2).replaceAll("%F", files.join(" "))]));
    if (!words.length) return;
    api.spawnCommand(words[0], words.slice(1)).catch((e) => setMessage(`Open With failed: ${errText(e)}`));
  }

  const sidePath = () => tab().paths[selSide()] || undefined;
  /** Pane popup, in the order of the reference editor's "Edit" popup. */
  const paneMenu = (s: Side): MenuRef[] => [
    "align-with", "isolate", "replacement",
    s === 0 ? "copy-right" : "copy-left",
    s === 0 ? "copy-line-right" : "copy-line-left",
    "indent-inc", "indent-dec", "-",
    "cut", "copy-text", "paste", "select-all", "delete", "-",
    "select-section", "compare-clipboard", "-",
    "ignored", "-",
    "open", "open-clipboard", "open-with",
    { id: `save-side-${s}`, menu: "File", label: "Save File", enabled: () => dirty()[s] && !readOnly(s), run: () => saveSide(s) },
    { id: `save-as-${s}`, menu: "File", label: "Save File As…", keys: "F12", enabled: () => !readOnly(s), run: () => saveAs(s) },
  ];
  /** Gutter popup: copy commands only. */
  const gutterMenu = (s: Side): MenuRef[] => [s === 0 ? "copy-right" : "copy-left", s === 0 ? "copy-line-right" : "copy-line-left"];

  const filterCmd = (f: Filter, label: string): Command => ({
    id: `show-${f}`, menu: "View", group: "filter", label, checked: () => filter() === f, run: () => setFilter(f),
  });
  registerCommands(tab().id, [
    ...sessionCommands({
      tab,
      title: "Text Compare",
      dirty: anyDirty,
      notify: setMessage,
      report: {
        kind: "text",
        enabled: () => !!result(),
        request: () => ({ type: "pair", kind: "text", left: tab().paths[0] ?? "", right: tab().paths[1] ?? "", view: { left: L(), right: R(), rules: rules() } }),
      },
      info: { enabled: () => !!result(), lines: () => textInfo(result()!) },
    }),
    { id: "settings", menu: "Session", group: "session", label: "Session Settings (Rules)…", checked: showRules, run: () => setShowRules(!showRules()) },
    { id: "format-settings", menu: "Session", group: "session", label: "Session Settings (Format & Importance)…", checked: showFormat, run: () => setShowFormat(!showFormat()) },
    { id: "swap", menu: "Session", group: "files", label: "Swap Sides", run: swap },
    { id: "reload", menu: "Session", group: "files", label: "Reload", keys: "F5", run: reload },
    { id: "recompare", menu: "Session", group: "files", label: "Recompare", keys: "Ctrl+F5", run: () => recompute(true) },
    { id: "compare-using", menu: "Session", group: "using", label: "Compare Files Using", submenu: () => ["as-hex", "as-table"], run: () => {} },
    { id: "as-hex", menu: "Session", hidden: true, label: "Hex Compare", enabled: () => tab().paths.slice(0, 2).every(Boolean), run: () => openTab({ kind: "hex", paths: [...tab().paths] }) },
    { id: "as-table", menu: "Session", hidden: true, label: "Table Compare", enabled: () => tab().paths.slice(0, 2).every(Boolean), run: () => openTab({ kind: "table", paths: [...tab().paths] }) },
    { id: "as-merge", menu: "Session", group: "using", label: "Merge Files", run: () => openTab({ kind: "merge", paths: [tab().paths[0] ?? "", tab().paths[1] ?? ""] }) },
    { id: "open", menu: "File", group: "open", label: "Open File…", keys: "Ctrl+O", run: openFile },
    { id: "open-clipboard", menu: "File", group: "open", label: "Open Clipboard", keys: "Shift+Ctrl+V", enabled: () => !readOnly(selSide()), run: openClipboard },
    {
      id: "open-with", menu: "File", group: "open", label: "Open With",
      submenu: () => [
        "open-default", "reveal", "-", "ow-edit", "ow-patch",
        ...(settings.openWith.length ? ["-" as const] : []),
        ...settings.openWith.map((a, i): Command => ({ id: `ow-user-${i}`, menu: "File", label: a.name, run: () => runOpenWith(a.command) })),
      ],
      run: () => {},
    },
    { id: "ow-edit", menu: "File", group: "open", hidden: true, label: "Text Edit", enabled: () => !!sidePath(), run: () => openTab({ kind: "edit", paths: [sidePath()!] }) },
    { id: "ow-patch", menu: "File", group: "open", hidden: true, label: "Text Patch", enabled: () => !!sidePath(), run: () => openTab({ kind: "patch", paths: [sidePath()!] }) },
    { id: "save", menu: "File", group: "save", label: "Save", keys: "Ctrl+S", enabled: anyDirty, run: saveAll },
    { id: "save-left", menu: "File", group: "save", label: "Save Left", enabled: () => dirty()[0], run: () => saveSide(0) },
    { id: "save-right", menu: "File", group: "save", label: "Save Right", enabled: () => dirty()[1], run: () => saveSide(1) },
    { id: "save-as", menu: "File", group: "save", label: "Save As…", keys: "F12", enabled: () => !readOnly(selSide()), run: () => saveAs(selSide()) },
    ...externalCommands(sidePath, setMessage),
    { id: "backup", menu: "File", group: "opt", label: "Create Backup on Save", checked: backup, run: () => setBackup(!backup()) },
    { id: "undo", menu: "Edit", group: "undo", label: "Undo", keys: "Ctrl+Z", run: undo },
    { id: "redo", menu: "Edit", group: "undo", label: "Redo", keys: "Ctrl+Y", altKeys: ["Shift+Ctrl+Z"], run: redo },
    { id: "cut", menu: "Edit", group: "clip", label: "Cut", keys: "Ctrl+X", enabled: () => hasSel() && !readOnly(selSide()), run: cutLines },
    { id: "copy-text", menu: "Edit", group: "clip", label: "Copy", keys: "Ctrl+C", run: copyText },
    { id: "paste", menu: "Edit", group: "clip", label: "Paste", keys: "Ctrl+V", enabled: () => !readOnly(selSide()), run: paste },
    { id: "delete", menu: "Edit", group: "clip", label: "Delete", keys: "Del", enabled: () => selLines(selSide()).length > 0 && !readOnly(selSide()) && !editing(), run: deleteLine },
    { id: "select-section", menu: "Edit", group: "sel", label: "Select Section", keys: "Ctrl+D", enabled: () => curHunk() >= 0, run: selectSection },
    { id: "select-all", menu: "Edit", group: "sel", label: "Select All", keys: "Ctrl+A", enabled: () => sideLineCount(paneFocus.focused()) > 0, run: selectAll },
    { id: "compare-clipboard", menu: "Edit", group: "sel", label: "Compare Selection to Clipboard", enabled: () => hasLineSel(), run: compareToClipboard },
    { id: "align-with", menu: "Edit", group: "align", label: "Align With…", keys: "F7", caption: () => (alignFrom() ? "Align With" : "Align With…"), enabled: hasSel, run: alignWith },
    { id: "isolate", menu: "Edit", group: "align", label: "Isolate", enabled: () => hasLineSel() && selLines(selSide()).length > 0, run: isolate },
    { id: "clear-align", menu: "Edit", group: "align", label: "Clear Manual Alignment", enabled: () => cuts().length > 0, run: () => (setCuts([]), recompute(true)) },
    { id: "cancel-align", menu: "Edit", group: "align", hidden: true, label: "Cancel Align With", keys: "Esc", visible: () => !!alignFrom(), run: () => (setAlignFrom(null), setMessage("")) },
    { id: "replacement", menu: "Edit", group: "align", label: "Replacement…", enabled: () => curHunk() >= 0, run: replacement },
    { id: "ignored", menu: "Edit", group: "align", label: "Ignored", checked: selIgnored, enabled: () => selHunks().length > 0, run: toggleIgnored },
    { id: "copy-left", menu: "Edit", group: "copy", label: "Copy to Left", keys: "Ctrl+L", enabled: () => !readOnly(0), run: () => copyHunk(0) },
    { id: "copy-right", menu: "Edit", group: "copy", label: "Copy to Right", keys: "Ctrl+R", enabled: () => !readOnly(1), run: () => copyHunk(1) },
    { id: "copy-line-left", menu: "Edit", group: "copy", label: "Copy Line to Left", keys: "Shift+Ctrl+L", enabled: () => hasSel() && !readOnly(0), run: () => copyLine(0) },
    { id: "copy-line-right", menu: "Edit", group: "copy", label: "Copy Line to Right", keys: "Shift+Ctrl+R", enabled: () => hasSel() && !readOnly(1), run: () => copyLine(1) },
    { id: "indent-inc", menu: "Edit", group: "copy", label: "Increase Indent", keys: "Shift+Ctrl+I", enabled: () => hasSel() && !readOnly(selSide()), run: () => indent(1) },
    { id: "indent-dec", menu: "Edit", group: "copy", label: "Decrease Indent", keys: "Shift+Ctrl+U", enabled: () => hasSel() && !readOnly(selSide()), run: () => indent(-1) },
    { id: "line-up", menu: "Search", hidden: true, label: "Line Up", keys: "Up", run: () => moveSel(-1) },
    { id: "line-down", menu: "Search", hidden: true, label: "Line Down", keys: "Down", run: () => moveSel(1) },
    { id: "sel-up", menu: "Search", hidden: true, label: "Extend Selection Up", keys: "Shift+Up", run: () => moveSel(-1, true) },
    { id: "sel-down", menu: "Search", hidden: true, label: "Extend Selection Down", keys: "Shift+Down", run: () => moveSel(1, true) },
    { id: "edit-line", menu: "Edit", group: "line", label: "Edit Line", keys: "F2", enabled: () => hasSel() && !readOnly(selSide()), run: () => setEditing({ ri: selRow(), side: selSide() }) },
    { id: "ins-after", menu: "Edit", group: "line", label: "Insert Line After", keys: "Ctrl+Enter", enabled: hasSel, run: () => insertLine(false) },
    { id: "ins-before", menu: "Edit", group: "line", label: "Insert Line Before", keys: "Shift+Ctrl+Enter", enabled: hasSel, run: () => insertLine(true) },
    { id: "edit-left", menu: "Edit", group: "text", label: "Edit Left as Text…", enabled: () => !readOnly(0), run: () => setEditAll(0) },
    { id: "edit-right", menu: "Edit", group: "text", label: "Edit Right as Text…", enabled: () => !readOnly(1), run: () => setEditAll(1) },
    { id: "next-diff", menu: "Search", group: "diff", label: "Next Difference Section", keys: "Ctrl+N", run: () => nextHunk(1) },
    { id: "prev-diff", menu: "Search", group: "diff", label: "Previous Difference Section", keys: "Ctrl+P", run: () => nextHunk(-1) },
    { id: "next-edit", menu: "Search", group: "edits", label: "Next Edit", keys: "Alt+Shift+Down", enabled: () => edited().some((e) => e.some(Boolean)), run: () => goRow(1, rowEdited, "edit") },
    { id: "prev-edit", menu: "Search", group: "edits", label: "Previous Edit", keys: "Alt+Shift+Up", enabled: () => edited().some((e) => e.some(Boolean)), run: () => goRow(-1, rowEdited, "edit") },
    { id: "next-rep", menu: "Search", group: "edits", label: "Next Replacement", enabled: () => !!result()?.rows.some((r) => r.p), run: () => goRow(1, (ri) => !!result()?.rows[ri]?.p, "replacement") },
    { id: "prev-rep", menu: "Search", group: "edits", label: "Previous Replacement", enabled: () => !!result()?.rows.some((r) => r.p), run: () => goRow(-1, (ri) => !!result()?.rows[ri]?.p, "replacement") },
    { id: "toggle-bookmark", menu: "Search", group: "bookmark", label: "Toggle Bookmark", keys: "Ctrl+F2", enabled: hasSel, run: toggleBookmark },
    { id: "next-bookmark", menu: "Search", group: "bookmark", label: "Next Bookmark", keys: "Alt+PgDn", enabled: () => bookmarks().size > 0, run: () => goRow(1, rowMarked, "bookmark") },
    { id: "prev-bookmark", menu: "Search", group: "bookmark", label: "Previous Bookmark", keys: "Alt+PgUp", enabled: () => bookmarks().size > 0, run: () => goRow(-1, rowMarked, "bookmark") },
    { id: "goto-bookmark", menu: "Search", group: "bookmark", label: "Go To Bookmark…", enabled: () => bookmarks().size > 0, run: goToBookmark },
    { id: "clear-bookmarks", menu: "Search", group: "bookmark", label: "Clear Bookmarks", keys: "Shift+Ctrl+F2", enabled: () => bookmarks().size > 0, run: () => setBookmarks(new Set<string>()) },
    { id: "next-exists", menu: "Search", group: "line", label: "Next Existing Line", keys: "Alt+Down", run: () => nextExisting(1) },
    { id: "prev-exists", menu: "Search", group: "line", label: "Previous Existing Line", keys: "Alt+Up", run: () => nextExisting(-1) },
    { id: "go-left", menu: "Search", group: "line", label: "Go Left", keys: "Alt+Left", run: () => paneFocus.focus(0, paneL) },
    { id: "go-right", menu: "Search", group: "line", label: "Go Right", keys: "Alt+Right", run: () => paneFocus.focus(1, paneR) },
    { id: "goto", menu: "Search", group: "line", label: "Go To Line…", keys: "Ctrl+G", run: goToLine },
    { id: "find", menu: "Search", group: "find", label: "Find…", keys: "Ctrl+F", inInputs: true, run: () => (setFindOpen(true), findInput?.focus(), findInput?.select()) },
    { id: "find-next", menu: "Search", group: "find", label: "Find Next", keys: "F3", run: () => find(1) },
    { id: "find-prev", menu: "Search", group: "find", label: "Find Previous", keys: "Shift+F3", run: () => find(-1) },
    { id: "replace", menu: "Search", group: "find", label: "Replace…", keys: "Ctrl+H", inInputs: true, run: () => (setFindOpen(true), setReplaceOpen(true), findInput?.focus()) },
    filterCmd("all", "Show All"),
    filterCmd("diffs", "Show Differences"),
    filterCmd("context", "Show Context"),
    filterCmd("same", "Show Same"),
    { id: "word-wrap", menu: "View", group: "wrap", label: "Word Wrap", checked: wrap, run: toggleWrap },
    { id: "syntax", menu: "View", group: "wrap", label: "Syntax Highlighting", checked: syntax, enabled: () => !!format()?.grammar?.length, run: () => setSyntax(!syntax()) },
    { id: "details-text", menu: "View", group: "details", label: "Text Details", checked: () => detailsMode() === "text", run: () => setDetailsMode("text") },
    { id: "details-hex", menu: "View", group: "details", label: "Hex Details", checked: () => detailsMode() === "hex", run: () => setDetailsMode("hex") },
    { id: "details-align", menu: "View", group: "details", label: "Alignment Details", checked: () => detailsMode() === "align", run: () => setDetailsMode("align") },
    { id: "visible-ws", menu: "View", group: "wrap", label: "Visible Whitespace", checked: showWs, run: () => setShowWs(!showWs()) },
    { id: "ignore-unimp", menu: "View", group: "rules", label: "Ignore Unimportant Differences", checked: ignoreUnimportant, run: () => setIgnoreUnimportant(!ignoreUnimportant()) },
  ]);
  const k = (id: string) => {
    const keys: Record<string, string> = { prev: "Ctrl+P", next: "Ctrl+N", cl: "Ctrl+L", cr: "Ctrl+R", undo: "Ctrl+Z", save: "Ctrl+S", f5: "F5" };
    return displayKeys(keys[id]);
  };

  const status = createMemo(() => {
    const r = result();
    if (!r) return busy() ? "Comparing…" : binaryHeld() ? "Binary files are not compared as text" : "";
    const imp = r.important;
    const unimp = r.unimportant;
    if (r.identical) return "Files are identical";
    if (imp === 0) return `Only unimportant differences (${unimp} section${unimp === 1 ? "" : "s"})`;
    return `${imp} difference section${imp === 1 ? "" : "s"}${unimp ? `, ${unimp} unimportant` : ""}`;
  });

  const sideInfo = (s: Side) => {
    const m = meta()[s];
    if (!m) return errors()[s] ? <span class="err-text">{errors()[s]}</span> : null;
    return (
      <span class="side-info">
        {fmtSize(m.size)} · {fmtTime(m.modified)} · {m.encoding}
        {m.bom ? " BOM" : ""} · {m.eol}
      </span>
    );
  };

  const selRowData = () => result()?.rows[selRow()];

  const paneOf = (s: Side) => (s === 0 ? paneL : paneR);

  /** Row at a viewport Y coordinate in pane `s`, clamped to the visible part of the pane. */
  function rowAtY(s: Side, clientY: number): number {
    const vis = visible();
    if (!vis.length) return -1;
    const pane = paneOf(s);
    const y = Math.max(0, Math.min(pane.clientHeight - 1, clientY - pane.getBoundingClientRect().top)) + pane.scrollTop;
    return vis[Math.min(vis.length - 1, rowAtScroll(y))];
  }

  /** Column of row `ri` in pane `s` under a viewport point: 0 before the text, the line end after it. */
  function colAt(s: Side, ri: number, x: number, y: number): number {
    const idx = result()?.rows[ri]?.[keyOf(s)];
    if (idx === undefined) return 0;
    const len = (lines(s)[idx] ?? "").length;
    const tx = paneOf(s).querySelector<HTMLElement>(`.trow[data-ri="${ri}"] .tx`);
    if (!tx) return y < paneOf(s).getBoundingClientRect().top ? 0 : len;
    const row = tx.parentElement!.getBoundingClientRect();
    if (y < row.top) return 0;
    if (y >= row.bottom) return len;
    if (x <= tx.getBoundingClientRect().left) return 0;
    const d = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const cy = Math.min(Math.max(y, row.top + 1), row.bottom - 1);
    const pos = d.caretPositionFromPoint?.(x, cy);
    const range = pos ? null : d.caretRangeFromPoint?.(x, cy);
    const node = pos?.offsetNode ?? range?.startContainer;
    if (!node || !tx.contains(node)) return len;
    const before = document.createRange();
    before.setStart(tx, 0);
    before.setEnd(node, pos?.offset ?? range!.startOffset);
    return Math.min(len, before.toString().length);
  }

  let endDrag: (() => void) | undefined;
  onCleanup(() => endDrag?.());
  // A native copy (VS Code's Edit > Copy runs one in the webview) takes the same text as Ctrl+C:
  // rows scrolled out of view during a long drag are no longer part of the DOM selection.
  const onCopy = (e: ClipboardEvent) => {
    if (!props.active || !e.clipboardData) return;
    if (e.target instanceof Element && e.target.closest("input, textarea, [contenteditable='true']")) return;
    const native = window.getSelection();
    if (native?.toString() && native.anchorNode && !paneL.contains(native.anchorNode) && !paneR.contains(native.anchorNode)) return;
    const text = selectionText();
    if (!text) return;
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  onCleanup(() => document.removeEventListener("copy", onCopy));
  /** Tracks a mouse drag from the caret row: the selected text by row and column, auto-scrolling at the edges. */
  function startDrag(s: Side, e: MouseEvent) {
    endDrag?.();
    const pane = paneOf(s);
    const anchor: TextPos = { ri: selRow(), col: colAt(s, selRow(), e.clientX, e.clientY) };
    let last = { x: e.clientX, y: e.clientY };
    const update = () => {
      const ri = rowAtY(s, last.y);
      if (ri < 0) return;
      const focus = { ri, col: colAt(s, ri, last.x, last.y) };
      const moved = focus.ri !== anchor.ri || focus.col !== anchor.col;
      batch(() => {
        setTextSel(moved ? { side: s, anchor, focus } : null);
        setSelSide(s);
        setSelAnchor(ri === anchor.ri ? -1 : anchor.ri);
        setSelRow(ri);
      });
    };
    const move = (ev: MouseEvent) => {
      last = { x: ev.clientX, y: ev.clientY };
      update();
    };
    // Scrolls at least this fast while the pointer is past the top or bottom; a native selection
    // auto-scroll counts toward it, so the two don't add up.
    let lastTop = pane.scrollTop;
    const autoScroll = window.setInterval(() => {
      const top = pane.getBoundingClientRect().top;
      const over = last.y < top ? last.y - top : Math.max(0, last.y - (top + pane.clientHeight));
      const want = Math.sign(over) * Math.min(Math.abs(over), 3 * editorRowHeight());
      const moved = pane.scrollTop - lastTop;
      if (want && Math.sign(moved) !== -Math.sign(want) && Math.abs(moved) < Math.abs(want)) pane.scrollTop += want - moved;
      lastTop = pane.scrollTop;
    }, 50);
    endDrag = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      pane.removeEventListener("scroll", update);
      clearInterval(autoScroll);
      endDrag = undefined;
    };
    const up = () => endDrag?.();
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    pane.addEventListener("scroll", update);
  }

  const Pane = (p: { side: Side }) => {
    const s = p.side;
    const key = s === 0 ? "l" : "r";
    const spansKey = s === 0 ? "ls" : "rs";
    return (
      <div
        class="tpane"
        id={`text-pane-${tab().id}-${s}`}
        ref={(el) => (s === 0 ? (paneL = el) : (paneR = el))}
        {...paneFocus.paneProps(s)}
        onScroll={(e) => onScroll(e.currentTarget, s === 0 ? paneR : paneL)}
      >
        <div
          class="tpane-inner"
          style={{
            height: `${layout()?.total ?? visible().length * editorRowHeight()}px`,
            width: wrap() ? "100%" : `calc(${(s === 0 ? maxL() : maxR()) + 2}ch + 82px)`,
          }}
        >
          <Index each={windowRows()}>
            {(item) => {
              const row = () => result()!.rows[item().ri];
              const idx = () => row()[key];
              const k = () => kindOf(row());
              const isEditing = () => editing()?.ri === item().ri && editing()?.side === s;
              /** Wrapped display segments of this side's line, with the diff highlights remapped. */
              const segs = () => wrapSegments(lines(s)[idx()!] ?? "", wrapCols(), settings.tabSize || 4, k() === "same" ? undefined : row()[spansKey]);
              /**
               * Gutter copy button, as in the reference editor: on the first row of
               * each difference section, or (with a line selection) on the first
               * selected row of the selected pane, which copies only those lines.
               */
              const gutBtn = (): "sec" | "line" | "sel" | null => {
                const ri = item().ri;
                if (readOnly(other(s))) return null;
                const t = dragSel();
                if (t && s === t.side) return ri === ordered(t)[0].ri ? "sel" : null;
                if (hasLineSel() && s === selSide()) return ri === selRange()[0] ? "line" : null;
                const h = row().h;
                return h !== undefined && hunkActive(h) && result()!.hunks[h].start === ri ? "sec" : null;
              };
              /** Set on mousedown when a plain left press lands on an editable line's text: its click edits. */
              let pressEdit = false;
              return (
                <div
                  class="trow"
                  data-ri={item().ri}
                  classList={{
                    [`k-${k()}`]: true,
                    filler: idx() === undefined,
                    cur: row().h !== undefined && row().h === cur(),
                    sel: item().ri === selRow(),
                    rsel: hasLineSel() && s === selSide() && inSel(item().ri),
                    "align-from": alignFrom()?.side === s && alignFrom()?.line === idx(),
                    "kb-target": item().ri === selRow() && s === selSide(),
                    bookmarked: idx() !== undefined && bookmarks().has(`${s}:${idx()}`),
                    edited: idx() !== undefined && !!edited()[s][idx()!],
                  }}
                  style={{ top: `${rowTop(item().vi)}px`, height: wrap() ? `${rowHeight(item().vi)}px` : undefined }}
                  onMouseDown={(e) => {
                    const ri = item().ri;
                    pendingEdit = null;
                    // Keep a line selection for its context menu.
                    if (e.button === 2 && s === selSide() && inSel(ri)) return;
                    setTextSel(null);
                    const from = alignFrom();
                    if (from && from.side !== s && idx() !== undefined) return completeAlign(from, { side: s, line: idx()! });
                    // Presses inside the open editor move its own cursor.
                    if ((e.target as HTMLElement).closest(".line-edit")) return void (pressEdit = false);
                    // The gutter and line number only select, so line commands (Del, Shift+Down…) stay one click away.
                    pressEdit = e.button === 0 && !e.shiftKey && !from && !readOnly(s) && !(e.target as HTMLElement).closest(".gut, .ln");
                    if (e.button === 0 && !e.shiftKey) caretHint = { ri, side: s, offset: caretOffsetAt(e, e.currentTarget, s, idx()) };
                    if (e.shiftKey && selRow() >= 0 && s === selSide()) {
                      e.preventDefault();
                      if (selAnchor() < 0) setSelAnchor(selRow());
                      setSelRow(ri);
                      return;
                    }
                    batch(() => {
                      setSelAnchor(-1);
                      setSelRow(ri);
                      setSelSide(s);
                      setCur(row().h ?? -1);
                    });
                    if (e.button === 0 && !(e.target as HTMLElement).closest("input")) startDrag(s, e);
                  }}
                  onDblClick={(e) => !readOnly(s) && setEditing({ ri: item().ri, side: s, caret: caretOffsetAt(e, e.currentTarget, s, idx()) })}
                  onMouseUp={() => {
                    // Edit on release rather than on click: keeping the previous line's edit re-renders rows
                    // between press and release, and the browser then drops the click.
                    if (!pressEdit) return;
                    pressEdit = false;
                    // A text drag (tracked by startDrag, or the browser's own selection, such as the word
                    // selection of a double-click) is not an edit click.
                    const sel = window.getSelection();
                    if (textSel() || (sel && !sel.isCollapsed)) return;
                    const ri = item().ri;
                    const offset = caretHint?.ri === ri && caretHint.side === s ? caretHint.offset : undefined;
                    setEditing({ ri, side: s, caret: offset });
                  }}
                  onContextMenu={(e) => showContextMenu(e, tab().id, paneMenu(s))}
                >
                  <span
                    class="gut"
                    classList={{ [`gm-${k()}`]: k() !== "same" }}
                    onContextMenu={(e) => {
                      setSelSide(s);
                      showContextMenu(e, tab().id, gutterMenu(s));
                    }}
                  >
                    <Show when={gutBtn()}>
                      {(b) => (
                        <button
                          class="gbtn"
                          classList={{ line: b() !== "sec", left: s === 1 }}
                          tabIndex={-1}
                          title={`${b() === "sel" ? "Copy selection" : b() === "line" ? "Copy selected lines" : "Copy section"} to ${s === 0 ? "right" : "left"} (${displayKeys(b() === "line" ? (s === 0 ? "Shift+Ctrl+R" : "Shift+Ctrl+L") : s === 0 ? "Ctrl+R" : "Ctrl+L")})`}
                          onMouseDown={(e) => {
                            pressEdit = false;
                            e.stopPropagation();
                          }}
                          onDblClick={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            const t = dragSel();
                            if (b() === "sel" && t) copySelection(other(s), t);
                            else if (b() === "line") copyRows(other(s), ...selRange());
                            else gutterCopy(row().h!, other(s));
                          }}
                        >
                          {s === 0 ? "▶" : "◀"}
                        </button>
                      )}
                    </Show>
                  </span>
                  <span class="ln">{idx() !== undefined ? idx()! + 1 : ""}</span>
                  <Show
                    when={isEditing()}
                    fallback={
                      <span class="tx">
                        {idx() !== undefined &&
                          (wrap() ? (
                            segs().map((seg, n, all) => {
                              // Syntax colours follow the raw line, so wrapped lines with tabs (expanded to spaces) go without.
                              const raw = lines(s)[idx()!] ?? "";
                              const at = all.slice(0, n).reduce((acc, x) => acc + x.text.length, 0);
                              const toks = raw.includes("\t") ? undefined : clipTokens(tokensOf(s, idx()), at, at + seg.text.length);
                              return (
                                <div class="txseg">
                                  <RichText text={seg.text} spans={seg.spans} cls={row().k === "unimportant" ? "hl-u" : "hl"} tokens={toks} ws={showWs()} />
                                  <Show when={showWs() && n === all.length - 1 && eolMark(s, idx()!)}>{(eol) => <EolMark eol={eol()} />}</Show>
                                </div>
                              );
                            })
                          ) : (
                            <>
                              <RichText
                                text={lines(s)[idx()!] ?? ""}
                                spans={k() === "same" ? undefined : row()[spansKey]}
                                cls={row().k === "unimportant" ? "hl-u" : "hl"}
                                tokens={tokensOf(s, idx())}
                                ws={showWs()}
                              />
                              <Show when={showWs() && eolMark(s, idx()!)}>{(eol) => <EolMark eol={eol()} />}</Show>
                            </>
                          ))}
                      </span>
                    }
                  >
                    <input
                      class="line-edit"
                      // Read once: live preview rewrites the line while it is typed, which must not reset the input.
                      value={untrack(() => editing()?.initial ?? (idx() !== undefined ? lines(s)[idx()!] : ""))}
                      ref={(el) =>
                        (editInput = el, queueMicrotask(() => {
                          el.focus();
                          const c = editing()?.caret ?? el.value.length;
                          el.setSelectionRange(c, c);
                        }))
                      }
                      onInput={(e) => scheduleLive(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitEdit(e.currentTarget.value);
                        if (e.key === "Escape") cancelEdit();
                        if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                          e.preventDefault();
                          editNeighbour(e.key === "ArrowUp" ? -1 : 1, e.currentTarget);
                        }
                        // A shortcut (Ctrl+R, Ctrl+S, F5…) keeps the edit and then runs as usual, since a single
                        // click opens the editor; text-editing keys stay in the editor.
                        if (isShortcut(e)) return void commitEdit(e.currentTarget.value);
                        e.stopPropagation();
                      }}
                      onBlur={(e) => !movingEditor && e.currentTarget === editInput && editing() && commitEdit(e.currentTarget.value)}
                    />
                  </Show>
                </div>
              );
            }}
          </Index>
        </div>
      </div>
    );
  };

  return (
    <div
      class="view"
      ref={(el) => dropTarget(el, sideDrop({ el: () => el, folders: false, sides: 2, apply: async (next) => {
        for (const s of [0, 1] as Side[]) if (next[s] !== undefined) await changePath(s, next[s]!);
      } }))}
    >
      <div class="toolbar">
        <SessionButtons tab={tab()} />
        <Btn icon="prev" title="Previous difference" kbd={k("prev")} onClick={() => nextHunk(-1)}>Prev</Btn>
        <Btn icon="next" title="Next difference" kbd={k("next")} onClick={() => nextHunk(1)}>Next</Btn>
        <span class="sep" />
        <Btn icon="copyLeft" title="Copy current section to left" kbd={k("cl")} onClick={() => copyHunk(0)} disabled={readOnly(0)}>Copy to Left</Btn>
        <Btn icon="copyRight" title="Copy current section to right" kbd={k("cr")} onClick={() => copyHunk(1)} disabled={readOnly(1)}>Copy to Right</Btn>
        <span class="sep" />
        <Btn icon="lineAdd" title="Insert empty line after selection" kbd="Ctrl+Enter" onClick={() => insertLine()}>Insert Line</Btn>
        <Btn icon="lineDelete" title="Delete selected line" kbd="Del" onClick={deleteLine}>Delete Line</Btn>
        <Btn icon="undo" title="Undo" kbd={k("undo")} onClick={undo}>Undo</Btn>
        <Btn icon="save" title="Save changed sides" kbd={k("save")} onClick={saveAll} disabled={!dirty()[0] && !dirty()[1]}>Save</Btn>
        <span class="sep" />
        <div class="seg">
          {(["all", "diffs", "context", "same"] as Filter[]).map((f) => (
            <Btn icon={({ all: "all", diffs: "diffs", context: "structure", same: "same" } as const)[f]} title={`Show ${f}`} active={filter() === f} onClick={() => setFilter(f)}>
              {{ all: "All", diffs: "Diffs", context: "Context", same: "Same" }[f]}
            </Btn>
          ))}
        </div>
        <Btn
          icon="minor"
          title="Treat unimportant differences (whitespace, blank lines…) as equal"
          active={ignoreUnimportant()}
          onClick={() => setIgnoreUnimportant(!ignoreUnimportant())}
        >
          Ignore unimportant
        </Btn>
        <Btn
          icon="filters"
          title="Ignore differences that are only whitespace: turns on the three whitespace rules and Ignore unimportant (CRLF and LF always match)"
          active={ignoreUnimportant() && wsIgnored()}
          onClick={() => {
            const on = !(ignoreUnimportant() && wsIgnored());
            setRules({ ...rules(), ignoreLeadingWs: on, ignoreTrailingWs: on, ignoreEmbeddedWs: on });
            if (on) setIgnoreUnimportant(true);
          }}
        >
          Ignore whitespace
        </Btn>
        <Btn icon="rules" title="Comparison rules" onClick={() => setShowRules(!showRules())} active={showRules()}>Rules</Btn>
        <Btn icon="wrap" title="Wrap lines to fit the display" active={wrap()} onClick={toggleWrap}>Wrap</Btn>
        <Btn icon="whitespace" title="Show spaces, tabs and line endings" active={showWs()} onClick={() => setShowWs(!showWs())}>Show Whitespace</Btn>
        <span class="sep" />
        <Btn icon="swap" title="Swap sides" onClick={swap}>Swap</Btn>
        <Btn icon="refresh" title="Reload files" kbd={k("f5")} onClick={reload}>Refresh</Btn>
        <SessionSaveButton tab={tab()} onSave={saveSession} />
      </div>
      <Show when={findOpen()}>
        <FindBar
          query={findQuery()}
          onQuery={setFindQuery}
          matchCase={findCase()}
          onMatchCase={setFindCase}
          regex={findRegex()}
          onRegex={setFindRegex}
          onFind={find}
          onClose={() => (setFindOpen(false), setReplaceOpen(false))}
          inputRef={(el) => (findInput = el)}
          replace={replaceOpen() ? { value: replaceText(), onValue: setReplaceText, onReplace: replaceCurrent, onReplaceAll: replaceAll } : undefined}
        />
      </Show>
      <Show when={showFormat()}>
        <FormatPanel
          formatName={formatName()}
          format={format()}
          onFormat={(name) => updateTab(tab().id, { options: { ...tab().options, format: name } })}
          encodings={encodings()}
          onEncodings={(enc) => {
            updateTab(tab().id, { options: { ...tab().options, encodings: enc } });
            void reloadEncodings();
          }}
          unimportant={rules().unimportantItems ?? format()?.unimportant ?? []}
          onUnimportant={(items) => setRules({ ...rules(), unimportantItems: items })}
        />
      </Show>
      <Show when={showRules()}>
        <RulesPanel rules={rules()} onChange={setRules}>
          <label>
            <input type="checkbox" checked={backup()} onChange={(e) => setBackup(e.currentTarget.checked)} /> Create backup on save
          </label>
        </RulesPanel>
      </Show>
      <Show when={isBinary()}>
        <div class="banner">
          One of the files looks binary.{" "}
          <Show when={bothArchives()}>
            <button class="link" onClick={() => openTab({ kind: "folder", paths: [...tab().paths] })}>Compare as Folders</button>{" · "}
          </Show>
          <button class="link" onClick={() => openTab({ kind: "hex", paths: [...tab().paths] })}>Open in Hex Compare</button>
          <Show when={binaryHeld()}>
            {" · "}
            <button class="link" onClick={() => { setTextAnyway(true); recompute(true); }}>Compare as text anyway</button>
          </Show>
        </div>
      </Show>
      <div class="paths two">
        <PathBar side={0} value={tab().paths[0] ?? ""} title={tab().titles?.[0]} onCommit={(p) => changePath(0, p)} readOnly={readOnly(0)} dirty={dirty()[0]} info={sideInfo(0)} onSave={() => saveSide(0)} saveTitle="Save left file" />
        <PathBar side={1} value={tab().paths[1] ?? ""} title={tab().titles?.[1]} onCommit={(p) => changePath(1, p)} readOnly={readOnly(1)} dirty={dirty()[1]} info={sideInfo(1)} onSave={() => saveSide(1)} saveTitle="Save right file" />
      </div>
      <div class="tcompare" classList={{ wrapped: wrap() }}>
        <div
          class="overview"
          ref={overview}
          title="Difference map"
          role="scrollbar"
          aria-label="Difference map"
          aria-orientation="vertical"
          aria-controls={`text-pane-${tab().id}-0 text-pane-${tab().id}-1`}
          aria-valuemin={0}
          aria-valuemax={maxScroll()}
          aria-valuenow={Math.max(0, Math.min(vp.scrollTop(), maxScroll()))}
          aria-disabled={!maxScroll()}
          tabIndex={visible().length ? 0 : -1}
          onClick={jumpOverview}
          onKeyDown={overviewKey}
        >
          <For each={overviewMarks()}>
            {(mark) => (
              <div
                class="ov-mark"
                classList={{ imp: mark.important, cur: cur() === mark.index }}
                style={{
                  top: `${rowTop(mark.start) / Math.max(1, layout()?.total ?? visible().length * editorRowHeight()) * 100}%`,
                  height: `max(2px, ${(rowTop(mark.end) - rowTop(mark.start)) / Math.max(1, layout()?.total ?? visible().length * editorRowHeight()) * 100}%)`,
                }}
                onClick={(event) => { event.stopPropagation(); if (event.button === 0) goHunk(mark.index); }}
              />
            )}
          </For>
          <Show when={visible().length}>
            <div class="ov-viewport" style={{ top: `${overviewArea().top}px`, height: `${overviewArea().height}px` }} />
          </Show>
        </div>
        <Pane side={0} />
        <div class="divider" />
        <Pane side={1} />
      </div>
      <div class="details" classList={{ [`details-${detailsMode()}`]: true }}>
        <Show when={selRowData()} fallback={<div class="muted">Select a line to see details. Click a line's text to edit it, or its line number to select it.</div>}>
          {(row) => {
            const left = () => (row().l !== undefined ? L()[row().l!] ?? "" : null);
            const right = () => (row().r !== undefined ? R()[row().r!] ?? "" : null);
            const views: Record<DetailsMode, () => JSX.Element> = {
              hex: () => <HexDetails left={left()} right={right()} />,
              align: () => <AlignDetails left={left() ?? ""} right={right() ?? ""} />,
              text: () => (
                <>
                  <div class="dline">
                    <span class="dl-tag">L</span>
                    <span class="tx">{left() !== null && <RichText text={left()!} spans={row().ls} cls="hl" ws={showWs()} />}</span>
                  </div>
                  <div class="dline">
                    <span class="dl-tag">R</span>
                    <span class="tx">{right() !== null && <RichText text={right()!} spans={row().rs} cls="hl" ws={showWs()} />}</span>
                  </div>
                </>
              ),
            };
            return <>{views[detailsMode()]()}</>;
          }}
        </Show>
      </div>
      <div class="statusbar">
        <span classList={{ "st-same": !!result()?.identical, "st-diff": (result()?.important ?? 0) > 0 }}>{status()}</span>
        <span class="muted">{message()}</span>
        <span class="spacer" />
        <button class="link" onClick={() => setEditAll(0)} disabled={readOnly(0)}>Edit left as text</button>
        <button class="link" onClick={() => setEditAll(1)} disabled={readOnly(1)}>Edit right as text</button>
      </div>
      <Show when={replacing()}>
        {(r) => (
          <ReplacementDialog
            initial={r()}
            onClose={() => setReplacing(null)}
            onOk={(rep) => {
              setReplacing(null);
              setRules({ ...rules(), replacements: [...(rules().replacements ?? []), rep] });
              setMessage(`Added replacement “${rep.from}” → “${rep.to}”.`);
            }}
          />
        )}
      </Show>
      <Show when={editAll() !== null}>
        <EditAllModal
          text={lines(editAll()!).join("\n")}
          onClose={() => setEditAll(null)}
          onApply={(t) => {
            const s = editAll()!;
            snapshot();
            editLines(s, t.length ? t.split(/\r\n|\n|\r/) : []);
            setEditAll(null);
            recompute(true);
          }}
        />
      </Show>
    </div>
  );
}

function EditAllModal(props: { text: string; onClose: () => void; onApply: (t: string) => void }) {
  let ta!: HTMLTextAreaElement;
  return (
    <Modal title="Edit text" onClose={props.onClose} wide>
      <textarea class="edit-all" ref={ta} value={props.text} spellcheck={false} />
      <div class="modal-actions">
        <button onClick={props.onClose}>Cancel</button>
        <button class="primary" onClick={() => props.onApply(ta.value)}>Apply</button>
      </div>
    </Modal>
  );
}

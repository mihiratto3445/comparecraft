import { createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { ask, getCurrentWindow, isEmbedded, message } from "./host";
import { isArchiveFile, isArchiveMember } from "./archivePath";
import { api, basename, type LaunchSpec, type MovedTab, type Session, type ViewKind } from "./api";
import { setSetting, settings, type WorkspaceTab } from "./settings";
import type { ComparisonListener, ComparisonStatus } from "./comparisonStatus";
import type { FileNavigator } from "./fileNav";
import { findFormat } from "./fileFormats";

export interface Tab {
  id: string;
  kind: ViewKind;
  paths: string[];
  titles: (string | null)[];
  readOnly: boolean[];
  options: Record<string, unknown>;
  sessionId: string;
  sessionName?: string;
  /** The named session is locked against Save Session. */
  locked?: boolean;
  dirty: boolean;
  output?: string | null;
  saveTarget?: string | null;
  noBackups?: boolean;
  /** Text Merge: resolve conflicts in favour of this side (-favorleft / -favorright). */
  favor?: "left" | "right" | null;
  expandAll?: boolean;
  filters?: string | null;
  /** Transient completion receiver for a file opened from a folder row. */
  onComparison?: ComparisonListener;
  /** Transient Next/Previous Difference Files navigator of the folder view that opened the file. */
  fileNav?: FileNavigator;
  /** The tab this one was opened from (a folder row, a subfolder); closing returns to it. */
  opener?: string;
}

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

const [state, setState] = createStore<{ tabs: Tab[]; active: string }>({ tabs: [], active: "home" });
export { state };

export const [sessionsVersion, setSessionsVersion] = createSignal(0);

export const KIND_LABEL: Record<ViewKind, string> = {
  home: "Home",
  text: "Text Compare",
  folder: "Folder Compare",
  sync: "Folder Sync",
  fmerge: "Folder Merge",
  merge: "Text Merge",
  hex: "Hex Compare",
  table: "Table Compare",
  picture: "Picture Compare",
  edit: "Text Edit",
  patch: "Text Patch",
};

export function tabTitle(t: Tab): string {
  if (t.sessionName) return t.sessionName;
  const names = t.paths.slice(0, t.kind === "merge" ? 2 : 2).filter(Boolean).map(basename);
  if (names.length === 0) return KIND_LABEL[t.kind];
  if (names.length === 2 && names[0] === names[1]) return names[0];
  return names.join(" ↔ ");
}

export function openTab(init: Partial<Tab> & { kind: ViewKind }): string {
  const tab: Tab = {
    id: uid(),
    paths: [],
    titles: [],
    readOnly: [],
    options: {},
    sessionId: uid(),
    dirty: false,
    ...init,
  };
  setState(produce((s) => {
    const at = settings.tabNewNext ? s.tabs.findIndex((t) => t.id === s.active) : -1;
    if (at >= 0) s.tabs.splice(at + 1, 0, tab);
    else s.tabs.push(tab);
    s.active = tab.id;
  }));
  return tab.id;
}

export function closeTab(id: string) {
  setState(produce((s) => {
    const i = s.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const opener = s.tabs[i].opener;
    s.tabs.splice(i, 1);
    if (s.active !== id) return;
    // Back to the view that opened this one while it is still open, else the neighbouring tab.
    s.active = (opener && s.tabs.some((t) => t.id === opener) ? opener : s.tabs[Math.max(0, i - 1)]?.id) ?? "home";
  }));
  if (state.tabs.length === 0 && settings.tabSingleCloseWindow) void getCurrentWindow().close();
}

/** Closes every tab without closing the window (loading a workspace). */
export function closeAllTabs() {
  setState(produce((s) => {
    s.tabs.splice(0);
    s.active = "home";
  }));
}

/** The open tabs, as stored in a workspace. */
export function currentWorkspace(): WorkspaceTab[] {
  return state.tabs
    .filter((t) => t.paths.some(Boolean))
    .map((t) => ({ kind: t.kind, paths: [...t.paths], options: JSON.parse(JSON.stringify(t.options ?? {})), sessionName: t.sessionName }));
}

/** Saves the open tabs under a name (Session › Save Workspace As). */
export function saveNamedWorkspace(name: string) {
  setSetting("workspaces", { ...settings.workspaces, [name]: currentWorkspace() });
}

/** Opens the tabs of a workspace. */
export function openWorkspace(ws: WorkspaceTab[]) {
  for (const w of ws) openTab({ kind: w.kind, paths: [...w.paths], options: { ...w.options }, sessionName: w.sessionName });
}

/** Saves the workspace chosen in Options › Startup on exit. */
export function saveWorkspace() {
  const target = settings.workspaceSave;
  if (target === "none") return;
  if (target === "last") setSetting("lastWorkspace", currentWorkspace());
  else saveNamedWorkspace(target);
}

/** Loads the workspace chosen in Options › Startup. */
export function restoreWorkspace() {
  const src = settings.workspaceLoad;
  if (src === "none") return;
  openWorkspace(src === "last" ? settings.lastWorkspace : (settings.workspaces?.[src] ?? []));
}

/** Moves a tab to position `index` among the tabs (dragging it along the tab bar). */
export function moveTab(id: string, index: number) {
  setState(produce((s) => {
    const from = s.tabs.findIndex((t) => t.id === id);
    const to = Math.max(0, Math.min(index, s.tabs.length - 1));
    if (from < 0 || from === to) return;
    const [tab] = s.tabs.splice(from, 1);
    s.tabs.splice(to, 0, tab);
  }));
}

/** Tabs move to a new window on the desktop only; the VS Code webview has one panel per comparison. */
export const canMoveTabs = () => !isEmbedded();

/** The state of a tab that carries over to another window (not its unsaved edits). */
export function movedTab(t: Tab): MovedTab {
  return {
    kind: t.kind,
    // A tab opened from the command line may lack titles and read-only flags.
    paths: [...(t.paths ?? [])],
    titles: [...(t.titles ?? [])],
    readOnly: [...(t.readOnly ?? [])],
    options: JSON.parse(JSON.stringify(t.options ?? {})),
    // The same session id, so the moved tab keeps updating its recent session.
    sessionId: t.sessionId,
    sessionName: t.sessionName,
    locked: t.locked,
    output: t.output,
    saveTarget: t.saveTarget,
    noBackups: t.noBackups,
    favor: t.favor,
    expandAll: t.expandAll,
    filters: t.filters,
  };
}

/** Opens a tab moved here from another window. */
export function openMovedTab(m: MovedTab) {
  return openTab({ ...m, paths: [...m.paths], titles: [...(m.titles ?? [])], readOnly: [...(m.readOnly ?? [])], options: m.options ?? {} });
}

/**
 * Moves a tab to a new window, opened at screen point `at` (where it was dropped) when given.
 * Unsaved changes stay behind, so a dirty tab asks first. True when the tab moved.
 */
export async function moveTabToNewWindow(id: string, at?: { x: number; y: number }): Promise<boolean> {
  const t = findTab(id);
  if (!t || !canMoveTabs()) return false;
  if (t.dirty && !(await ask(`“${tabTitle(t)}” has unsaved changes, which will not move to the new window. Move it anyway?`, { kind: "warning" }))) return false;
  try {
    await api.moveTabToNewWindow(movedTab(t), at?.x, at?.y);
  } catch (e) {
    await message(`Cannot open a new window: ${e instanceof Error ? e.message : String(e)}`, { kind: "error" });
    return false;
  }
  closeTab(id);
  return true;
}

export function activate(id: string) {
  setState("active", id);
}

export function updateTab(id: string, patch: Partial<Tab>) {
  setState("tabs", (t) => t.id === id, patch);
}

export function findTab(id: string): Tab | undefined {
  return state.tabs.find((t) => t.id === id);
}

export function reportComparison(tab: Tab, paths: readonly string[], result: ComparisonStatus) {
  const current = findTab(tab.id);
  if (!current || paths.length !== current.paths.length || paths.some((p, i) => p !== current.paths[i])) return;
  current.onComparison?.(paths, result);
}

/**
 * Records the comparison as a recent (auto-saved) session, or as a named one; a named session
 * replaces the saved session of that name unless it is locked.
 */
export async function persistSession(tab: Tab, name?: string) {
  if (!tab.paths.some(Boolean)) return false;
  const saved = !!name;
  const existing = name ? await api.findSession(name) : null;
  if (existing?.locked) throw new Error(`The session “${existing.name}” is locked. Use Save Session As to save it under another name.`);
  const session: Session = {
    // A named tab's restored identity must not let an automatic recent overwrite its saved entry.
    id: existing?.id ?? (saved ? uid() : tab.sessionName ? `recent:${tab.sessionId}` : tab.sessionId),
    name: name ?? tabTitle(tab),
    kind: tab.kind,
    paths: [...tab.paths],
    options: JSON.parse(JSON.stringify(tab.options ?? {})),
    modified: Date.now(),
    saved,
    locked: false,
  };
  try {
    await api.saveSession(session);
  } catch (e) {
    // Automatic recent-session callers are intentionally fire-and-forget. Report their failures,
    // but let named saves reject so Save Session cannot announce a false success.
    if (saved) throw e;
    await message(`Save session failed: ${e instanceof Error ? e.message : String(e)}`, { title: "Session", kind: "error" })
      .catch((error) => console.error("Could not display session error", error));
    return false;
  }
  if (saved) updateTab(tab.id, { sessionId: session.id, sessionName: name, locked: false });
  setSessionsVersion((v) => v + 1);
  return true;
}

/** Locks or unlocks the named session of a tab. */
export async function setSessionLocked(tab: Tab, locked: boolean) {
  const s = tab.sessionName ? await api.findSession(tab.sessionName) : null;
  if (!s) throw new Error("Save the session first.");
  await api.saveSession({ ...s, locked });
  updateTab(tab.id, { locked });
  setSessionsVersion((v) => v + 1);
}

/** Replaces a tab with a new one in the same place (Session › Clear Session). */
export function replaceTab(id: string, init: Partial<Tab> & { kind: ViewKind }) {
  const tab: Tab = { id: uid(), paths: [], titles: [], readOnly: [], options: {}, sessionId: uid(), dirty: false, ...init };
  setState(produce((s) => {
    const i = s.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    s.tabs[i] = tab;
    if (s.active === id) s.active = tab.id;
  }));
}

/**
 * The view a session reopens in. An auto-saved Hex Compare of two archive files dates from before
 * their archive type was readable (e.g. `.deb`), so it reopens as a folder compare like a fresh open.
 */
export function sessionKind(s: Pick<Session, "kind" | "paths" | "saved">): ViewKind {
  const archives = !isEmbedded() && s.paths.length > 1 && s.paths.every((p) => !!p && isArchiveFile(p));
  return !s.saved && s.kind === "hex" && archives ? "folder" : s.kind;
}

export function openSession(s: Session) {
  openTab({
    kind: sessionKind(s),
    paths: [...s.paths],
    options: (s.options as Record<string, unknown>) ?? {},
    sessionId: s.saved ? uid() : s.id,
    sessionName: s.saved ? s.name : undefined,
    locked: s.saved && !!s.locked,
  });
}

/** Opens a compare tab for two paths, choosing the viewer from the file type and file formats. */
export async function openAuto(paths: string[], forceKind?: ViewKind, onComparison?: ComparisonListener, fileNav?: FileNavigator) {
  let kind: ViewKind | undefined = forceKind;
  if (!kind) {
    if (paths.length >= 3) kind = "merge";
    else {
      const infos = await Promise.all(paths.filter(Boolean).map((p) => api.pathInfo(p)));
      const first = infos.find((i) => i.exists) ?? infos[0];
      if (!first) kind = "text";
      else if (first.isDir) kind = "folder";
      // Two archive files compare as folders of their contents (desktop only).
      else if (!isEmbedded() && infos.length > 1 && infos.every((i) => i.exists && isArchiveFile(i.path))) kind = "folder";
      else kind = viewerFor(first.path, first.kind);
    }
  }
  if (kind !== "folder" && kind !== "sync" && kind !== "fmerge" && !forceKind && (await openExternal(paths, kind))) return "";
  // Items inside archives are read-only.
  const readOnly = paths.map(isArchiveMember);
  const opener = state.active !== "home" ? state.active : undefined;
  return openTab({ kind, paths, onComparison, fileNav, opener, ...(readOnly.some(Boolean) ? { readOnly } : {}) });
}

/** The viewer for a file: its file format's, else what the engine detected (binary files stay in Hex Compare). */
export function viewerFor(path: string, detected: string): ViewKind {
  const viewers: readonly string[] = ["text", "hex", "table", "picture"];
  const fallback = (viewers.includes(detected) ? detected : "text") as ViewKind;
  const fmt = findFormat(path);
  if (!fmt || fmt.kind === "external") return fallback;
  if (fmt.kind === "text") return fallback === "hex" ? "hex" : "text";
  return fmt.kind;
}

/** Runs an External file format's compare or merge command; true when it handled the comparison. */
async function openExternal(paths: string[], kind: ViewKind): Promise<boolean> {
  if (isEmbedded()) return false;
  const fmt = findFormat(paths.find(Boolean) ?? "");
  const cmd = kind === "merge" ? fmt?.external?.merge : fmt?.external?.compare;
  if (fmt?.kind !== "external" || !cmd?.trim()) return false;
  try {
    await api.runExternal(cmd, paths);
  } catch (e) {
    await message(`${fmt.name}: ${e instanceof Error ? e.message : String(e)}`, { title: "External format", kind: "error" });
  }
  return true;
}

export async function openSpec(spec: LaunchSpec) {
  if (spec.message) {
    alert(spec.message);
    if (spec.kind === "home" && !spec.paths.length) return;
  }
  if (spec.kind === "home") {
    activate("home");
    return;
  }
  if (spec.kind === "session") {
    const s = spec.session ? await api.findSession(spec.session) : null;
    if (s) openSession(s);
    else alert(`No saved session named "${spec.session}"`);
    return;
  }
  openTab({
    kind: spec.kind,
    paths: spec.paths,
    titles: spec.titles,
    readOnly: spec.readOnly,
    output: spec.output,
    saveTarget: spec.saveTarget,
    noBackups: spec.noBackups,
    favor: spec.favor,
    expandAll: spec.expandAll,
    filters: spec.filters,
  });
}

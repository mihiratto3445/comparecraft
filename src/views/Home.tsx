import { ask, message, open as openDialog, save as saveDialog } from "../host";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { api, errText, fmtTime, type Session, type ViewKind } from "../api";
import { PathBar } from "../components/common";
import { Icon, type IconName } from "../components/icons";
import { promptText } from "../components/Prompt";
import { settings } from "../settings";
import { KIND_LABEL, openAuto, openSession, openTab, sessionsVersion, setSessionsVersion } from "../store";
import { dropTarget, openDropped, type DropItem } from "../fileDrop";

type Kind = { kind: ViewKind; icon: IconName; help: string };

/** The main comparison types, drawn large. */
const MAIN_KINDS: Kind[] = [
  { kind: "folder", icon: "kindFolder", help: "Compare two folder trees and copy, delete or sync items." },
  { kind: "fmerge", icon: "kindFolderMerge", help: "Three-way merge of two changed folders against their common base." },
  { kind: "sync", icon: "kindFolderSync", help: "Update or mirror one folder into another." },
  { kind: "text", icon: "kindText", help: "Line-by-line text diff with intraline highlights and editing." },
  { kind: "merge", icon: "kindTextMerge", help: "Three-way merge of left/right changes against a common base." },
  { kind: "edit", icon: "kindTextEdit", help: "Edit a single text file." },
];

/** The specialised comparison types, drawn small. */
const MORE_KINDS: Kind[] = [
  { kind: "hex", icon: "kindHex", help: "Byte-level comparison of binary files." },
  { kind: "picture", icon: "kindPicture", help: "Pixel comparison of images with blend and difference modes." },
  { kind: "table", icon: "kindTable", help: "Cell-by-cell comparison of CSV/TSV data with key columns." },
];

const ALL_KINDS = [...MAIN_KINDS, ...MORE_KINDS];
/** Icon for a comparison type, also used on the tabs. */
export const kindIcon = (kind: ViewKind): IconName => ALL_KINDS.find((k) => k.kind === kind)?.icon ?? "session";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const MONTH_DAYS = 30;
const SIDEBAR_ICON = 16;
const DETAIL_ICON = 28;
const MAIN_ICON = 44;
const MORE_ICON = 20;
/** Sessions tree indentation, in pixels: per level, before a group's twisty, and before a leaf. */
const INDENT = { level: 14, group: 4, leaf: 18 } as const;

/** Quick-compare exit codes (see src-tauri/src/quick.rs). */
const QC = { binarySame: 1, rulesSame: 2, binaryDiff: 11, similar: 12, different: 13, error: 100 } as const;
const QC_TEXT: Record<number, string> = {
  [QC.binarySame]: "Files are binary same",
  [QC.rulesSame]: "Files are the same according to comparison rules",
  [QC.binaryDiff]: "Files are binary different",
  [QC.similar]: "Files are similar (only unimportant differences)",
  [QC.different]: "Files are different",
};

/** "Today", "Yesterday", "3 days ago"… for grouping auto-saved sessions, as calendar days. */
function ageLabel(modified: number, now = Date.now()): string {
  const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((startOfDay(now) - startOfDay(modified)) / DAY_MS);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < WEEK_DAYS) return `${days} days ago`;
  const weeks = Math.floor(days / WEEK_DAYS);
  if (days < MONTH_DAYS) return weeks === 1 ? "Last week" : `${weeks} weeks ago`;
  return "Older";
}

/** Groups newest-first sessions by age, keeping the order of first appearance. */
function byAge(items: Session[]): [string, Session[]][] {
  return items.reduce<[string, Session[]][]>((groups, s) => {
    const label = ageLabel(s.modified);
    const last = groups.at(-1);
    if (last?.[0] === label) last[1].push(s);
    else groups.push([label, [s]]);
    return groups;
  }, []);
}

export default function Home() {
  const [a, setA] = createSignal("");
  const [b, setB] = createSignal("");
  const [qcResult, setQcResult] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [closed, setClosed] = createSignal<ReadonlySet<string>>(new Set(["new"]));

  /** Optional "quick compare" verdict for two files before opening a view (Options › Startup). */
  async function compare() {
    setQcResult("");
    if (settings.quickCompareShow) {
      const [ia, ib] = await Promise.all([api.pathInfo(a()), api.pathInfo(b())]);
      if (ia.exists && ib.exists && !ia.isDir && !ib.isDir) {
        const code = await api.quickCompare(a(), b(), settings.quickCompareRules ? "rules" : "binary");
        setQcResult(QC_TEXT[code] ?? "Files could not be compared");
        const different = code >= QC.binaryDiff && code < QC.error;
        if (!(different && settings.quickCompareOpenIfDiff)) return;
      }
    }
    await openAuto([a(), b()]);
  }

  const [sessions, { refetch }] = createResource(sessionsVersion, () => api.listSessions());
  const matching = createMemo(() => {
    const q = query().trim().toLowerCase();
    const all = sessions() ?? [];
    return q ? all.filter((s) => [s.name, ...s.paths].some((t) => t?.toLowerCase().includes(q))) : all;
  });
  const saved = () => matching().filter((s) => s.saved).sort((x, y) => x.name.localeCompare(y.name));
  const recent = () => matching().filter((s) => !s.saved).sort((x, y) => y.modified - x.modified);
  const selected = () => (sessions() ?? []).find((s) => s.id === selectedId()) ?? null;

  const isOpen = (group: string) => !closed().has(group) || !!query().trim();
  const toggle = (group: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (!next.delete(group)) next.add(group);
      return next;
    });

  const changed = () => {
    setSessionsVersion((v) => v + 1);
    void refetch();
  };

  async function remove(s: Session) {
    if (!(await ask(`Delete session "${s.name}"?`, { kind: "warning" }))) return;
    await api.deleteSession(s.id);
    if (selectedId() === s.id) setSelectedId(null);
    changed();
  }

  /** Session files are CompareCraft settings files that hold sessions only, so Import Settings reads them too. */
  const SESSION_FILE_FILTER = [{ name: "CompareCraft session", extensions: ["json"] }];

  /** Writes one session to a file to share with someone else. */
  async function exportSession(s: Session) {
    const path = await saveDialog({ defaultPath: `${s.name}.json`, filters: SESSION_FILE_FILTER });
    if (!path) return;
    try {
      await api.exportSettings(path, null, [s.id]);
    } catch (e) {
      await message(`Could not export the session: ${errText(e)}`, { title: "Export Session", kind: "error" });
    }
  }

  /** Adds the sessions in a shared session (or settings) file; a session already here is replaced after asking. */
  async function importSession() {
    const path = await openDialog({ filters: SESSION_FILE_FILTER });
    if (typeof path !== "string") return;
    try {
      const { sessions: incoming } = await api.readSettingsFile(path);
      if (!incoming.length) return void (await message("The file has no sessions.", { title: "Import Session" }));
      const have = new Set((sessions() ?? []).map((x) => x.id));
      const clash = incoming.filter((x) => have.has(x.id)).map((x) => x.name);
      if (clash.length && !(await ask(`Replace the existing session(s) ${clash.join(", ")}?`, { title: "Import Session", kind: "warning" }))) return;
      await api.importSessions(incoming.map((x) => ({ ...x, saved: true })), false);
      changed();
      setSelectedId(incoming[0].id);
    } catch (e) {
      await message(`Could not import the session: ${errText(e)}`, { title: "Import Session", kind: "error" });
    }
  }

  async function rename(s: Session) {
    const name = (await promptText("Edit Session", "Session name:", s.name))?.trim();
    if (!name || name === s.name) return;
    await api.saveSession({ ...s, name });
    changed();
  }

  /** A collapsible group in the sessions tree. */
  const Group = (p: { id: string; label: string; depth: number; children: () => unknown }) => (
    <li role="treeitem" aria-expanded={isOpen(p.id)}>
      <button class="tree-row tree-group" style={{ "padding-left": `${p.depth * INDENT.level + INDENT.group}px` }} onClick={() => toggle(p.id)}>
        <span class="twisty" aria-hidden="true">{isOpen(p.id) ? "▾" : "▸"}</span>
        <Icon name={p.id === "new" ? "kindFolderSync" : "sessions"} size={SIDEBAR_ICON} />
        <span>{p.label}</span>
      </button>
      <Show when={isOpen(p.id)}>
        <ul role="group">{p.children() as never}</ul>
      </Show>
    </li>
  );

  const SessionRow = (p: { s: Session; depth: number }) => (
    <li role="treeitem" aria-selected={selectedId() === p.s.id}>
      <button
        class="tree-row"
        classList={{ selected: selectedId() === p.s.id }}
        style={{ "padding-left": `${p.depth * INDENT.level + INDENT.leaf}px` }}
        title={p.s.paths.filter(Boolean).join("\n")}
        onClick={() => setSelectedId(p.s.id)}
        onDblClick={() => openSession(p.s)}
        onKeyDown={(e) => {
          if (e.key === "Enter") openSession(p.s);
          if (e.key === "Delete") void remove(p.s);
        }}
      >
        <Icon name={kindIcon(p.s.kind)} size={SIDEBAR_ICON} />
        <span class="tree-label">{p.s.name}</span>
      </button>
    </li>
  );

  /** A comparison icon: click for an empty comparison, or drop files or folders on it to open them in that kind. */
  const KindButton = (p: { k: Kind; size: number; class: string }) => (
    <button
      class={p.class}
      title={p.k.help}
      ref={(el) => dropTarget(el, { drop: (items) => openTab({ kind: p.k.kind, paths: items.map((i) => i.path) }) })}
      onClick={() => openTab({ kind: p.k.kind })}
    >
      <Icon name={p.k.icon} size={p.size} />
      <span>{KIND_LABEL[p.k.kind]}</span>
    </button>
  );

  /** One dropped item fills the next empty Quick compare box (or starts a new pair); more open a comparison. */
  const nextBox = () => (a() && !b() ? 1 : 0);
  function dropOnHome(items: DropItem[]) {
    if (items.length > 1) return openDropped(items);
    if (nextBox() === 1) return setB(items[0].path);
    if (a() && b()) setB("");
    setA(items[0].path);
  }

  return (
    <div
      class="home"
      ref={(el) => dropTarget(el, {
        drop: dropOnHome,
        highlight: (items) => [...el.querySelectorAll(items.length > 1 ? ".quick" : `.quick .pathbar[data-side="${nextBox()}"]`)],
      })}
    >
      <aside class="home-sidebar">
        <div class="home-sidebar-title">Sessions</div>
        <ul class="session-tree" role="tree" aria-label="Sessions">
          <Group id="new" label="New" depth={0} children={() => (
            <For each={ALL_KINDS}>
              {(k) => (
                <li role="treeitem">
                  <button class="tree-row" style={{ "padding-left": `${INDENT.leaf}px` }} title={k.help} onClick={() => openTab({ kind: k.kind })}>
                    <Icon name={k.icon} size={SIDEBAR_ICON} />
                    <span class="tree-label">{KIND_LABEL[k.kind]}</span>
                  </button>
                </li>
              )}
            </For>
          )} />
          <Group id="saved" label="Saved" depth={0} children={() => (
            <Show when={saved().length} fallback={<li class="tree-empty muted small">Use “Save Session” in any comparison.</li>}>
              <For each={saved()}>{(s) => <SessionRow s={s} depth={0} />}</For>
            </Show>
          )} />
          <Group id="auto" label="Auto-saved" depth={0} children={() => (
            <Show when={recent().length} fallback={<li class="tree-empty muted small">Comparisons you open are listed here.</li>}>
              <For each={byAge(recent())}>
                {([label, items]) => (
                  <Group id={`auto:${label}`} label={label} depth={1} children={() => <For each={items}>{(s) => <SessionRow s={s} depth={1} />}</For>} />
                )}
              </For>
            </Show>
          )} />
        </ul>
        <div class="home-sidebar-tools">
          <button class="icon-btn" title="New Folder Compare" aria-label="New session" onClick={() => openTab({ kind: "folder" })}>+</button>
          <button class="icon-btn" title="Delete the selected session" aria-label="Delete session" disabled={!selected()} onClick={() => selected() && void remove(selected()!)}>−</button>
          <button class="icon-btn" title="Import a shared session file" aria-label="Import session" onClick={() => void importSession()}>⤓</button>
          <input type="search" placeholder="Search sessions" aria-label="Search sessions" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        </div>
      </aside>

      <main class="home-main">
        <Show when={selected()}>
          {(s) => (
            <section class="session-detail" aria-label="Selected session">
              <h2>
                <Icon name={kindIcon(s().kind)} size={DETAIL_ICON} />
                <span>{s().name}</span>
              </h2>
              <div class="muted small">{KIND_LABEL[s().kind] ?? s().kind} · {s().saved ? "Saved" : "Auto-saved"} {fmtTime(s().modified)}</div>
              <ul class="session-paths">
                <For each={s().paths.filter(Boolean)}>{(path) => <li>{path}</li>}</For>
              </ul>
              <div class="session-actions">
                <button class="primary" onClick={() => openSession(s())}>Open</button>
                <button onClick={() => void rename(s())}>Edit</button>
                <button title="Save this session to a file to share it" onClick={() => void exportSession(s())}>Export…</button>
              </div>
            </section>
          )}
        </Show>

        <p class="home-hint">
          Drag folders or files onto a comparison icon,
          <br />
          or click one to begin:
        </p>
        <div class="kind-grid">
          <For each={MAIN_KINDS}>{(k) => <KindButton k={k} size={MAIN_ICON} class="kind-btn" />}</For>
        </div>
        <div class="kind-row">
          <For each={MORE_KINDS}>{(k) => <KindButton k={k} size={MORE_ICON} class="kind-btn small" />}</For>
        </div>

        <section class="quick" aria-label="Quick compare">
          <h3>Quick compare</h3>
          <PathBar side={0} dropKind="any" value={a()} onCommit={setA} placeholder="Left file or folder…" />
          <PathBar side={1} dropKind="any" value={b()} onCommit={setB} placeholder="Right file or folder…" />
          <button class="primary" disabled={!a() || !b()} onClick={() => void compare()}>
            Compare
          </button>
          <Show when={qcResult()}>
            <div class="qc-result">
              {qcResult()} <button class="link-btn" onClick={() => void openAuto([a(), b()])}>Open view</button>
            </div>
          </Show>
          <div class="muted small">The viewer is chosen automatically from the file type (folder, text, table, image or binary). Type a path and press Enter, use ‘…’ to browse, or drag files or folders here: one fills the next box, two open the comparison at once.</div>
        </section>
      </main>
    </div>
  );
}

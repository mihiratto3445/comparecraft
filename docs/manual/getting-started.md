# Getting Started

This page shows how to install CompareCraft, start your first comparisons and find your way around the window.

## Install CompareCraft

### Download an installer

Installers are published on the [CompareCraft releases page](https://github.com/Antebios/comparecraft/releases):

| System | Packages |
| --- | --- |
| Linux | `.deb`, `.rpm`, AppImage |
| Windows | `.msi`, NSIS `.exe` |
| macOS | `.dmg` for Apple Silicon and Intel |

Download the package for your system and install it the usual way.

On macOS 12 or later, the full app bundle also contains an experimental Finder context-menu extension.
Move the app to Applications, choose the desired [File manager integration](options.md#file-manager-integration)
actions, and enable CompareCraft in System Settings's Finder Extensions section. Source/ad-hoc builds may
require properly authorized signatures and App Group entitlements before the extension can run. The app
itself can still be used without Finder integration.

!!! note "Unsigned downloads"
    The downloads are not code-signed yet. On Windows, if SmartScreen warns you, choose **More info**, then **Run anyway**. On macOS, the first time you start CompareCraft, right-click it in Applications and choose **Open**.

### Arch Linux and Omarchy

On Arch-based systems you can build and install a package from the `packaging/arch` folder of the source code:

```sh
cd packaging/arch && makepkg -si
```

On Omarchy, CompareCraft then appears in the app launcher (`Super+Space`).

### Build from source

If no installer fits your system, you can build CompareCraft yourself. You need:

- Rust (stable, installed with rustup) and Node.js 20 or later.
- On Linux, the WebKitGTK 4.1 development files and a C toolchain. For example, on Debian and Ubuntu:

  ```sh
  sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libglib2.0-dev
  ```

- On Windows, the Microsoft C++ Build Tools ("Desktop development with C++") and WebView2. WebView2 is preinstalled on Windows 10 (1803 or later) and Windows 11.
- On macOS, the Xcode Command Line Tools (`xcode-select --install`).

Then build:

```sh
git clone https://github.com/Antebios/comparecraft.git
cd comparecraft
npm install
npm run app:build
```

The installers are written to `src-tauri/target/release/bundle/`. To build only the two programs without installers, run `npm run app:build:bin`. This creates `comparecraft` (the application) and `ccomp` (the [console version](console.md)) in `src-tauri/target/release/`.

## Start CompareCraft

Start CompareCraft from your application menu or launcher, or from a terminal:

```sh
comparecraft
comparecraft left.txt right.txt
comparecraft folderA folderB
```

When you give two paths, CompareCraft opens the matching comparison right away. See [Command Line](command-line.md) for all the ways to start it from a terminal.

CompareCraft runs as a single instance. If it is already running, starting it again with new paths opens a new tab in the existing window.

## The Home view

The Home view is always the first tab, labeled **⌂ CompareCraft**. It has a **Sessions** tree on the left and the comparison types on the right:

![Home view with the Sessions tree on the left, the selected saved session with Open and Edit buttons, the comparison icons and Quick compare](images/home.jpg)

- **Sessions** tree:
  - **New** lists every kind of comparison; click one to open it empty.
  - **Saved** holds the comparisons you saved by name. See [Sessions](sessions.md).
  - **Auto-saved** holds the comparisons you opened recently, grouped by age (**Today**, **Yesterday**, **3 days ago**…). They are listed here automatically.
  - Click a session to show its paths above the comparison types, with **Open** and **Edit** (rename) buttons. Double-click a session, or select it and press `Enter`, to open it.
  - Below the tree, **+** opens a new Folder Compare, **−** deletes the selected session, and the search box filters the tree by name or path.
- **Comparison types**: a large icon for **Folder Compare**, **Folder Merge**, **Folder Sync**, **Text Compare**, **Text Merge** and **Text Edit**, and smaller ones for **Hex Compare**, **Picture Compare** and **Table Compare**. Click one to open an empty comparison of that kind, or drag files or folders from your file manager onto it to open them in that kind of comparison.
- **Quick compare**: two boxes for a left and a right file or folder, and a **Compare** button.

To return to the Home view from anywhere, press `Alt+Home` or choose **Session > Home**. In Text, Table, Hex and Picture Compare you can also click **Home** on the toolbar.

## Toolbars

Each comparison view has a toolbar of buttons with an icon above a short label, for example **Prev** and **Next**, **Copy to Left**, **All**, **Diffs** and **Same**, **Swap** and **Refresh**. Related buttons are grouped and separated by thin lines, and a display filter that is on, such as **All**, is shown pressed. Hover over a button to see what it does. To hide the toolbar, turn off **View > Toolbar** (or **Show toolbar in views** in the Options).

## Start a comparison

### From a comparison icon

1. Click a comparison icon on the Home view: **Folder Compare**, **Folder Merge**, **Folder Sync**, **Text Compare**, **Text Merge**, **Text Edit**, **Hex Compare**, **Picture Compare** or **Table Compare**.
2. A new tab opens with empty path bars.
3. Type a path into each path bar and press `Enter`, or click the **…** button next to the path bar to browse for it.

When both sides are filled in, CompareCraft compares them. You can also start an empty comparison from the **Session > New Session** submenu: **Folder Compare**, **Folder Sync**, **Folder Merge**, **Text Compare**, **Text Merge**, **Table Compare**, **Hex Compare** or **Picture Compare**.

### With Quick compare

1. Type or paste a path into **Left file or folder…** and **Right file or folder…**, click **…** next to a box to browse, or drag files and folders onto the Home view (see [Drag and drop](#drag-and-drop)).
2. Click **Compare** or press `Enter`.

CompareCraft picks the view for you:

- If either path is a folder, it opens a Folder Compare.
- Otherwise it chooses by file type, as set in **Tools > File Formats**: pictures open in Picture Compare, `.csv`, `.tsv` and `.tab` files in Table Compare, files with binary content in Hex Compare, and everything else in Text Compare.

You can make Quick compare show a one-line result first ("Files are binary same", "Files are different" and so on) instead of opening a view. Turn on **Show quick compare results for two files before opening a view** in [Options](options.md#startup). Click **Open view** next to the result to open the comparison anyway.

### From a folder comparison

In a [Folder Compare](folder-compare.md), double-click a file, or select it and press `Enter`, to open the two versions in the matching file comparison.

### By dragging files onto the window

Drag one or more files or folders from your file manager and drop them anywhere on the CompareCraft window. A hint covers the window while you drag.

A single item dropped on an open comparison fills the side you drop it on: drop on the left half and the left file or folder is replaced, drop on the right half and the right side is. The side that would take the drop marks its path bar while you drag, so you can see the target before you let go. The side keeps its own rules, so it asks before discarding unsaved changes, and the comparison reloads in place. Views with a single path (an editor, a patch) keep their file and are not retargeted by a drop.

Anything else opens a new tab:

| Dropped | Opens |
| --- | --- |
| One item, not over a comparison | That item on its own side, ready for you to choose the other side |
| One item, over a comparison | The left or right side under the pointer |
| Two files | The view chosen by file type, as in Quick compare |
| Two folders | A Folder Compare |
| Three files | A Text Merge: two changed files against a base |
| Four files | A Text Merge whose fourth file is written as the output |

More than four items, or a drop that mixes a folder with files, compares the first two and says so. A drop only opens or reloads a comparison: it never copies, moves or deletes anything.

Dropping needs a file-system path, which the desktop app always has. The VS Code webview opens comparisons through its extension instead and does not accept drops.

## Choose files and folders

Each comparison has a path bar above each side:

- Type a path and press `Enter` to load it.
- Click **…** to browse for a file or folder.
- A **RO** badge means that side is read-only. A **●** badge means that side has unsaved changes.

To exchange the left and right sides, click **Swap** on the toolbar or choose **Session > Swap Sides**.

### Drag and drop

You can drag files and folders from your file manager onto CompareCraft. While you drag, the path box that will receive an item is outlined.

- **On a comparison:** drop one item on a side's path box, or anywhere on that half of the view, to replace that side. Drop two items to replace the left and right sides together. In Text Merge and Folder Merge, a third item replaces the base. If a side has unsaved changes, you are asked first.
- **Items of another kind:** folders dropped on a file comparison, or files dropped on a folder comparison, open in a new tab with the matching view.
- **On a Home comparison icon:** the items open in that kind of comparison, in the order you dropped them (left, right, then base). For example, drop two files on **Hex Compare** to compare their bytes.
- **Elsewhere on the Home view:** one item fills the next empty Quick compare box. When both boxes are filled, it starts a new pair. Two items open their comparison at once, and three open a merge.
- **On the tab bar:** the items open in a new tab.

In the [VS Code extension](https://github.com/Antebios/comparecraft/tree/main/extensions/vscode), hold `Shift` and drag from the VS Code Explorer or an editor tab. VS Code doesn't pass the paths of files dropped from the system file manager to the comparison; use **…** or the Explorer's **CompareCraft** commands instead.

## Work with tabs

Every comparison opens in its own tab. Each tab shows the kind of view, the session name or the names of the two files (for example `old.txt ↔ new.txt`), and a **●** when it has unsaved changes.

- Press `Ctrl+T` (**Session > New Tab**) to go to the Home view and start another comparison.
- Press `Ctrl+Tab` and `Shift+Ctrl+Tab` to switch to the next or previous tab.
- Click a tab's **✕**, middle-click the tab, or press `Ctrl+W` to close it.
- Drag a tab along the tab bar to reorder the tabs.
- Drag a tab off the tab bar and drop it anywhere else (outside the window, too) to move it to a new window there. Right-clicking a tab, or **Session > Move Tab to New Window**, does the same. The tab keeps its paths and settings; unsaved changes stay behind, so CompareCraft asks first when there are any.

How tabs open and close can be changed on the [Tabs page of the Options](options.md#tabs).

## Save your work

- In file comparisons, `Ctrl+S` saves the files you changed. Each view's page describes its save commands.
- **Save Session** (`Shift+Ctrl+S`) saves the comparison itself, with its paths and settings, under a name so you can reopen it later. See [Sessions](sessions.md).

## Close tabs and exit

If a tab has unsaved changes, CompareCraft asks before closing it. You can turn this off with **Warn when closing a tab with unsaved changes** in [Options](options.md#tabs).

To exit, press `Ctrl+Q` or choose **Session > Exit**. If any tabs have unsaved changes, CompareCraft asks whether to quit anyway.

## The menus

The menu bar changes with the active view. Menus that have no commands for the current view are hidden.

| Menu | What it contains |
| --- | --- |
| Session | Home, new tabs and comparisons, tab switching, saving the session, session settings, swapping sides, reloading, and Exit. |
| File | In file comparisons: opening, saving and Open With commands. |
| Actions | In folder comparisons: opening, copying, moving, deleting, renaming and synchronizing items. |
| Edit | Undo and redo, clipboard commands, copying differences, and selection commands. |
| Search | Next and previous difference, Find, and Go To commands. |
| View | Display filters, view modes and the toolbar. |
| Tools | Options, File Formats, Profiles, settings export and import, snapshots, the text editor and the patch viewer. |
| Help | CompareCraft Help (`F1`), Keyboard Shortcuts (`Shift+F1`), Online Manual and About CompareCraft. |

Press `F10` to open the menu bar from the keyboard. Right-click, press the Menu key or press `Shift+F10` to open the context menu for the current selection.

!!! tip "Built-in help"
    **Help > CompareCraft Help** (`F1`) opens this manual inside the app, at the page for the current view. **Help > Online Manual** opens the manual website.

## Next steps

- [Folder Compare](folder-compare.md)
- [Text Compare](text-compare.md)
- [Sessions](sessions.md)
- [Options](options.md)

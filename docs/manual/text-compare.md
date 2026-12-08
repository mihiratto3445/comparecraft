# Text Compare

Text Compare shows two text files side by side, lines up the matching lines, and highlights what changed, down to the characters within a line. You can copy changes from one side to the other, edit either side, and save each side on its own.

![Text Compare with an inline highlighted change, four difference-map marks and a blue viewport highlight](images/text-compare-current.png)

## Start a text comparison

- On the Home view, click the **Text Compare** icon or choose **Session > New Text Compare**, then type a file path in each path bar and press `Enter` (or click **…** to browse). You can also drag files onto either side; see [Drag and drop](getting-started.md#drag-and-drop).
- On the Home view, enter two text files under **Quick compare** and click **Compare**.
- In a [Folder Compare](folder-compare.md), double-click a text file.
- From a terminal, run `comparecraft left.txt right.txt`.

To load a different file into one side, click in that side and choose **File > Open File…** (`Ctrl+O`). **File > Open Clipboard** (`Shift+Ctrl+V`) replaces the side with the text on the clipboard.

If one of the files contains binary data, a banner says "One of the files looks binary." Click **Open in Hex Compare** to compare the files byte by byte instead.

## The window

- The **toolbar** with navigation, copy, editing, save, view and rules buttons.
- The **path bars**. Each shows the file path, a **💾** button to save that side, a **RO** badge if the file is read-only, and a **●** badge when the side has unsaved changes. Below the path, a line shows the file size, modification time, encoding (with "BOM" if the file has a byte order mark) and line ending style.
- The **difference map** at the far left: a narrow strip that shows where differences occur among the displayed lines. A bordered, translucent highlight shows the area currently visible in the text panes. Click a difference mark to select and jump to that section, or click empty space in the strip to center that location in both panes.
- The **two text panes**, each with a gutter, line numbers and the text.
- The **details pane** at the bottom, which shows the selected line from both sides, one above the other, so you can see small differences in long lines. Until you select a line it says "Select a line to see details. Click a line's text to edit it, or its line number to select it."
- The **status bar**, which summarizes the result: "Files are identical", "Only unimportant differences (N sections)" or "N difference sections, M unimportant".

## Read the differences

Lines that match are aligned side by side. Where a line exists on one side only, the other side shows an empty gap.

- **Red** lines are important differences.
- **Blue** lines are unimportant differences, for example a change only in whitespace or letter case, depending on the [comparison rules](#comparison-rules).
- **Purple** lines are orphans: lines that exist on one side only.
- Within changed lines, the characters that differ are highlighted.

The gutter next to each pane has a colored mark on every line that differs.

These are the default colors. You can change them on the [Colors, Fonts page of the Options](options.md#colors-fonts).

A group of neighboring changed lines is a **difference section**. Navigation and copy commands work on whole sections.

## Show all, differences or context

Use the buttons on the toolbar (or the **View** menu) to choose which lines are shown:

| Button | View menu | Shows |
| --- | --- | --- |
| All | Show All | Every line |
| Diffs | Show Differences | Only the lines that differ |
| Context | Show Context | The lines that differ, with a few unchanged lines around them |
| Same | Show Same | Only the lines that match |

The number of context lines (3 by default) is set with **Context lines (Show Context):** on the [Text Editing page of the Options](options.md#text-editing).

**Ignore unimportant** (**View > Ignore Unimportant Differences**) treats unimportant differences as equal, so that they are not shown as differences and Next Difference skips them. It is off by default.

**Ignore whitespace** is the quick switch for whitespace noise: it turns the three whitespace rules on or off together and, when switching on, also turns on **Ignore unimportant**, so lines that differ only in whitespace stop appearing as differences. CRLF and LF line endings are always treated as equal, so a file that only differs in its line endings is never reported as different.

**Wrap** (**View > Word Wrap**) wraps long lines to fit the pane instead of scrolling horizontally. Lines break at spaces when possible, and a word longer than the pane is broken at the pane edge. Both panes keep their aligned rows at the same height, and the difference map, scrolling and navigation follow the wrapped layout. Wrapping is off by default and is remembered per comparison tab.

**Show Whitespace** (**View > Visible Whitespace**) draws each space as `·`, each tab as `→` and the end of each line as the file's line ending (`CRLF`, `LF` or `CR`; `¶` for a file with mixed line endings). A last line without a line break has no marker. The markers are only drawn on screen: text you copy and the saved file are unchanged. It is off by default and is remembered per comparison tab.

### Syntax highlighting

**View > Syntax Highlighting** colours comments, strings, keywords and numbers using the grammar of the file's [file format](file-formats.md). It is on by default (the **Syntax highlighting** program default lives in settings.json as `syntaxHighlight`) and is remembered per comparison tab. Files whose format has no grammar are shown uncoloured.

## Move between differences

- Click **Next** or press `Ctrl+N` to go to the next difference section. Click **Prev** or press `Ctrl+P` to go to the previous one. (**Search > Next Difference Section** and **Search > Previous Difference Section**.)
- **Search > Next Existing Line** (`Alt+Down`) and **Previous Existing Line** (`Alt+Up`) move to the next line that exists on the current side, skipping gaps.
- **Search > Go Left** (`Alt+Left`) and **Go Right** (`Alt+Right`) move the cursor to the other pane.
- **Search > Go To Line…** (`Ctrl+G`) asks for a line number on the left side and jumps to it.
- Use `Up` and `Down` to move between lines.
- **Search > Next Edit** (`Alt+Shift+Down`) and **Previous Edit** (`Alt+Shift+Up`) go to lines you changed since the file was loaded or saved. Edited lines have an orange bar in the gutter.
- **Search > Next Replacement** and **Previous Replacement** go to lines that are unimportant only because of a [replacement](#replacements).
- **Search > Next Difference Files** (`Shift+Ctrl+N`) and **Previous Difference Files** (`Shift+Ctrl+P`) appear when the comparison was opened from a [folder comparison](folder-compare.md). They open the next or previous differing (or one-sided) file of that folder comparison in this tab, so you don't have to go back to the folder view. If this side has unsaved changes, CompareCraft asks first. The same commands exist in Hex, Table, Picture Compare and Text Merge.

### Bookmarks

- **Search > Toggle Bookmark** (`Ctrl+F2`) bookmarks the current line, or removes its bookmark. A bookmarked line number is highlighted.
- **Next Bookmark** (`Alt+PgDn`) and **Previous Bookmark** (`Alt+PgUp`) move between bookmarks, wrapping around.
- **Go To Bookmark…** lists the bookmarks (`L12` is left line 12) and jumps to the one you type.
- **Clear Bookmarks** (`Shift+Ctrl+F2`) removes them all.

Bookmarks follow their lines when you edit the text above them. Reloading a side clears its bookmarks.

On the [Next Difference page of the Options](options.md#next-difference) you can make CompareCraft go to the first difference when the files are loaded, and wrap around at the end of the file.

The difference map follows the **All**, **Diffs**, **Context** and **Same** display filters. Its viewport highlight updates when either pane scrolls or the window resizes; the **Same** view has no difference marks. Clicking the map changes the vertical position without changing the horizontal scroll position. With the map focused, use `Up`/`Down`, `Page Up`/`Page Down`, or `Home`/`End` to scroll both panes.

![Text panes scrolled to line 91 with four red difference marks and a blue viewport rectangle in the map at the far left](images/text-difference-map.png)

*The red marks locate difference sections; the blue rectangle tracks the visible lines.*

## Copy a difference to the other side

The quickest way to copy a change is the arrow in the gutter:

- On the first line of each difference section, the gutter of the left pane shows **▶** ("Copy section to right") and the gutter of the right pane shows **◀** ("Copy section to left"). Click the arrow to copy the whole section to the other side.
- If you select several lines, the arrow appears on the first selected line instead and copies only the selected lines ("Copy selected lines to right" or "Copy selected lines to left").
- If you select text by dragging, the arrow appears on its first line and copies only the selected text ("Copy selection to right" or "Copy selection to left").

The arrows are hidden when the target side is read-only.

You can also use the toolbar and keyboard:

| Action | Toolbar | Keys |
| --- | --- | --- |
| Copy the selected text, or else the selected lines or the current section, to the left | ⇐ Copy to Left | `Ctrl+L` |
| Copy the selected text, or else the selected lines or the current section, to the right | Copy to Right ⇒ | `Ctrl+R` |
| Copy the selected lines (whole lines) to the left | | `Shift+Ctrl+L` |
| Copy the selected lines (whole lines) to the right | | `Shift+Ctrl+R` |

Right-click the gutter to see the copy commands for that side. Right-clicking inside a selection keeps it, so **Copy to Left** or **Copy to Right** in the popup menu copies the selection.

### Copy selected text

Drag across one or more lines to select text, then use **Copy to Left** or **Copy to Right**. The selected text replaces the matching text on the other side in one step (one **Undo** reverts it):

- Lines covered by the selection are replaced, including unchanged lines and several difference sections at once.
- When the selection starts or ends partway through a line, the other side keeps its text before the start and after the end. For example, selecting only `05` in `## 56001 2026_11_05` and copying it to a left side that reads `## 56001 2026_11_06 draft` gives `## 56001 2026_11_05 draft`.
- A selection that ends at the very start of a line leaves that line out. Empty lines the drag starts or ends on are included.

Dragging past the top or bottom of the pane scrolls it.

## Select lines

- Click a line to select it and make its pane the current side.
- Drag across lines to select text; the lines it covers are selected too.
- `Shift`+click, or `Shift+Up` and `Shift+Down`, extends the selection to a range of lines.
- **Edit > Select Section** (`Ctrl+D`) selects every line of the current difference section.
- **Edit > Select All** (`Ctrl+A`) selects every line of the focused side, even lines hidden by a filter; **Copy** (`Ctrl+C`) then copies only that side. The difference map has no selection of its own, so `Ctrl+A` there does nothing.

## Edit the text

Both sides can be edited, unless a file is read-only:

- Click a line's text to edit it in place, with the cursor where you clicked. `Up` and `Down` keep the change and move the cursor to the line above or below, and clicking another line keeps it too. Press `Enter` to accept the change or `Esc` to cancel it. While you type, the comparison updates after a short pause, so the line's difference colors and alignment follow your edit; `Esc` puts the line back as it was, and one **Undo** reverts an accepted edit.
- Click a line number to select the line without editing it, for example to delete it or extend the selection with `Shift+Down`. Typing then opens the line for editing with the character added at its end. `F2` (**Edit > Edit Line**) opens the selected line in the editor.
- **Insert Line** (`Ctrl+Enter`, **Edit > Insert Line After**) inserts an empty line after the selected line. **Edit > Insert Line Before** (`Shift+Ctrl+Enter`) inserts one before it.
- **Delete Line** (`Del`, **Edit > Delete**) deletes the selected lines.
- **Edit > Cut** (`Ctrl+X`), **Copy** (`Ctrl+C`) and **Paste** (`Ctrl+V`) work on the selected lines.
- **Edit > Increase Indent** (`Shift+Ctrl+I`) and **Decrease Indent** (`Shift+Ctrl+U`) change the indentation of the selected lines.
- **Edit > Edit Left as Text…** and **Edit Right as Text…** (or the **Edit left as text** and **Edit right as text** links in the status bar) open the whole side in a text box, where you can make larger changes. Click **Apply** to keep them.
- **Undo** (`Ctrl+Z`) and **Edit > Redo** (`Ctrl+Y` or `Shift+Ctrl+Z`) undo and redo changes.

The comparison is updated as you edit.

## Save your changes

Each side is saved on its own:

- Click **Save** on the toolbar or press `Ctrl+S` (**File > Save**) to save every side that has changed.
- Click the **💾** button in a path bar, or choose **File > Save Left** or **File > Save Right**, to save just that side.
- **File > Save As…** (`F12`) saves the current side under a new name.

When a file is saved, CompareCraft keeps its encoding, byte order mark, line ending style and whether it ends with a newline. A file with mixed line endings is saved with LF line endings.

### Backups

Turn on **File > Create Backup on Save** (or **Create backup on save** in the rules panel) to make a backup copy of each file before it is overwritten. The starting value and the backup file name come from the [Backups page of the Options](options.md#backups).

### Reloading

**Session > Reload** (`F5`, or **Refresh** on the toolbar) reads both files from disk again. If you have unsaved changes, CompareCraft asks "Reload from disk and discard unsaved changes?" **Session > Recompare** (`Ctrl+F5`) runs the comparison again without reloading.

## Find and replace text

1. Press `Ctrl+F` (**Search > Find…**). The find bar opens.
2. Type the text. Turn on **Match case** or **Regular expression** if needed.
3. Press `Enter` or click **▼** for the next match, and `Shift+Enter` or **▲** for the previous one.

The search covers both sides. If nothing matches, the status bar says so. **Find Next** (`F3`) and **Find Previous** (`Shift+F3`) repeat the search. Click **✕** to close the find bar.

**Search > Replace…** (`Ctrl+H`) adds a **Replace** row:

- **Replace** replaces the matches on the current line of the selected side and finds the next match.
- **Replace All** replaces every match on the selected side (click a line of the side first). The status bar says how many were replaced.

With **Regular expression**, `$1`, `$2`… in the replacement insert the matching groups; otherwise the replacement is used as typed. Replacements can be undone with **Edit > Undo**. Find & Replace works the same way in [Text Merge](text-merge.md) (on the output) and [Text Edit](editing-and-patches.md).

## Details pane

The pane under the text shows the current line of both sides. Choose what it shows on the **View** menu:

- **Text Details** (default): both lines in full, with their differences highlighted.
- **Hex Details**: the UTF-8 bytes of both lines in hexadecimal, bytes that differ at the same position highlighted. Useful for invisible characters such as non-breaking spaces.
- **Alignment Details**: both lines character by character, aligned, with a gap where one side has no matching character.

## Comparison rules

Click **Rules** on the toolbar (or choose **Session > Session Settings (Rules)…**) to show the rules panel. Changes take effect immediately.

### Unimportant differences

Checked items count as unimportant differences (shown in blue) instead of important ones (red):

- **Leading whitespace**
- **Trailing whitespace**
- **Embedded whitespace**
- **Character case**
- **Blank lines**: a blank (or whitespace-only) line that exists on one side only.

All five are on by default.

**Orphan lines always important**: when checked, lines that exist on one side only are always important differences, whatever their text. When unchecked (the default), an orphan line counts as unimportant when all of its text is unimportant, such as a blank line while **Blank lines** is checked.

**Compare line endings**: when checked, and the two files use different line endings (for example CRLF on one side and LF on the other), every paired line is an important difference. When unchecked (the default), line endings are ignored. Files with mixed line endings are not compared this way, because only the file's overall style is known; the status bar shows each file's line endings.

### Alignment

**Alignment:** chooses how lines are matched between the two files:

- **Standard** (default): matches runs of identical lines.
    - **Skew tolerance:** how many lines ahead to search for matching runs (default 2000).
- **Unaligned**: pairs lines only where they already line up, without searching ahead for matches.
- **Myers O(ND)**: finds the smallest set of inserted and deleted lines.
- **Patience Diff**: anchors the alignment on lines that appear only once in each file.

**Closeness matching** (Standard and Patience Diff, on by default) pairs the remaining differing lines by how similar their characters are. **Never align differences** shows differing lines as orphans instead of pairing them.

### Replacements

A replacement makes a specific change unimportant. For example, if a name was renamed everywhere, add a replacement from the old name to the new one: lines that differ only by that change are then treated as unimportant.

1. Click **Add…** in the rules panel, or select a difference and choose **Edit > Replacement…** (the dialog is filled in from the current section).
2. Enter the **Text:** and **Replace with:** values. Turn on **Regular expression** to use a pattern.
3. Click **OK**.

The replacements are listed in the rules panel. Click **✕** on a replacement to remove it.

### Mark sections as ignored

Select one or more difference sections and choose **Edit > Ignored** to treat them as unimportant. Choose it again to remove the mark.

## Fix the alignment by hand

If CompareCraft lines up the wrong lines, you can correct it:

- **Align With** (`F7`): select a line on one side and press `F7`. The status bar says "Align With: click the right line to align with left line N (Esc cancels)." Click the line on the other side that should be next to it.
- **Isolate**: select some lines and choose **Edit > Isolate**. The selected lines are aligned on their own, apart from the lines around them.
- **Clear Manual Alignment** removes all manual alignments.

## Compare a selection with the clipboard

Select some lines and choose **Edit > Compare Selection to Clipboard**. A new Text Compare tab opens with the selection on the left ("Selection") and the clipboard text on the right ("Clipboard").

## Other commands

- **Swap** (**Session > Swap Sides**) exchanges the left and right files.
- **Session > Compare Files Using Hex Compare** opens the same files in [Hex Compare](hex-compare.md).
- **Session > Merge Files** opens the two files in [Text Merge](text-merge.md).
- **File > Open With** opens the current file with **Open with Default Application** or **Show in File Manager**, in **Text Edit** or **Text Patch** (see [Editing Files and Viewing Patches](editing-and-patches.md)), or with an application you added on the [Open With page of the Options](options.md#open-with).
- **Save Session** (`Shift+Ctrl+S`) saves the comparison. See [Sessions](sessions.md).

## Context menu

Right-click a line to open the context menu. It contains **Align With**, **Isolate**, **Replacement**, the copy and indent commands, **Cut**, **Copy**, **Paste**, **Select All**, **Delete**, **Select Section**, **Compare Selection to Clipboard**, **Ignored**, **Open File**, **Open Clipboard**, **Open With**, **Save File** and **Save File As…**.

## File format, importance and encodings

Choose **Session > Session Settings (Format & Importance)…** to show the format panel:

- **Format:** the [file format](file-formats.md) used for this comparison. **Auto** picks it from the file name (the left file's, else the right's).
- **Left encoding** and **Right encoding:** read a side with a specific encoding (UTF-8, UTF-16, Windows code pages, ISO-8859, Shift_JIS, GBK, Big5, EUC-KR and more) instead of detecting it. The side is reloaded; saving keeps that encoding.
- **Importance:** one checkbox per grammar item of the format (for example **Comments**, **Strings**, **Keywords**). Unchecked items are unimportant: lines that differ only in them become unimportant differences, and a line made only of unimportant items counts as blank. The defaults come from the format (comments are unimportant in the built-in programming formats).

## Encodings and line endings

CompareCraft reads UTF-8 (with or without a byte order mark), UTF-16 (with a byte order mark) and, for files that are not valid UTF-8, Windows-1252, unless you choose an encoding in the format panel. It detects LF, CRLF and CR line endings, and shows "Mixed" when a file uses more than one. The encoding and line ending of each file are shown below its path.

Differences in line endings or encoding alone do not make lines different, because the comparison works on the text of each line.

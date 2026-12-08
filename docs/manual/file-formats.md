# File Formats

File formats decide which view opens a file and, for text files, how CompareCraft reads, compares, colours and saves it. Choose **Tools > File Formats…** to see and edit them.

## The list

Formats are checked from the top: the first format whose **Masks** match the file name is used (masks are `;`-separated, `*` and `?` wildcards, case-insensitive). The built-in list covers C/C++, C#, Java (and Kotlin, Groovy, Scala), JavaScript/TypeScript, Python, Rust, Go, SQL, XML/HTML, JSON, INI (and TOML, properties), shell scripts, Batch/PowerShell, Markdown and YAML, followed by **Picture** and **Table** and a catch-all **Everything else**.

- **New Text…** and **New External…** add a format below the selected one; **Copy** duplicates it.
- **Delete**, **Move Up** and **Move Down** change the list.
- **Restore Defaults** brings back the built-in list.
- **OK** saves the list (in settings.json, as `fileFormats`); **Cancel** discards your changes.

The **Type** of a format picks the view: **Text Compare**, **Table Compare**, **Picture Compare**, **Hex Compare** or an **External program**. Binary files stay in Hex Compare even when a text format matches their name.

## Grammar

A text format's grammar splits each line into grammar items, such as comments, strings, keywords and numbers. Each rule has an **Item** name (several rules can share one, such as `//` and `/* */` comments) and a **Kind**:

- **line**: from **Start** to the end of the line (`//`, `#`, `--`).
- **block**: from **Start** to **End**, which may be on a later line. **Escape** skips the character after it (`\` in `"a\"b"`); **One line** keeps the item on one line.
- **list**: whole words from a space-separated list (keywords).
- **regex**: a regular expression matched at each position (numbers, tags). Use the syntax shared by JavaScript and Rust; look-ahead is not supported.

At each position the first rule that matches wins, so put comments and strings before keywords. **Colour** picks the syntax highlighting colour. **Weight** steers line alignment: lines made only of **low** items (for example lone braces) count less when CompareCraft lines up the two files, **high** items count more.

## Importance

Check the grammar items that are unimportant by default. In a comparison, differences only in unimportant items are unimportant differences, and you can change the choice for one comparison with **Session > Session Settings (Format & Importance)…** in [Text Compare](text-compare.md#file-format-importance-and-encodings).

## Misc

- **Tab stop** and **Insert spaces instead of tabs**: used by **Increase Indent** and **Decrease Indent**.
- **Lines are independent**: comments and strings never continue onto the next line.
- **Column-based data**: in-line differences are compared character by character instead of word by word, for fixed-width data.

## Conversion

- **Load command**: a program that converts the file to text before comparing it. `%s` is the original file and `%t` the text file the program must write, for example `pdftotext %s %t`.
- **Save command** (optional): converts the edited text back when saving. `%s` is the saved text and `%t` the original file.
- **Disable editing**: converted files are read-only.
- **Characters per line**: breaks longer lines on load (0 = off).
- **Trim trailing whitespace on save** and **Convert leading spaces to tabs on save** (using the tab stop).

## External formats

An external format hands files to another program:

- **Compare**: run instead of opening a comparison (`%1` left file, `%2` right file).
- **Merge**: run for a three-way merge (`%1` left, `%2` right, `%3` base, `%4` output).
- **Quick compare**: used by `ccomp -qc` and `comparecraft -qc` (rules mode); exit code 0 means the files are the same.

"""Convert CompareCraft's MkDocs manual (docs/manual) into GitHub wiki pages.

Usage: python3 scripts/manual-to-wiki.py <repo-root> <out-dir> <owner/repo> <branch>

Writes one page per manual page (index.md becomes Home), plus _Sidebar.md in the order of
mkdocs.yml's nav and a _Footer.md pointing back to docs/manual. Links between manual pages
become wiki links, images load from the repository, and "!!! tip" admonitions become GitHub
alerts. To publish, copy the pages into a clone of <owner/repo>.wiki.git, then commit and push:

    git clone https://github.com/<owner/repo>.wiki.git /tmp/wiki
    python3 scripts/manual-to-wiki.py . /tmp/wiki <owner/repo> main
    git -C /tmp/wiki add -A && git -C /tmp/wiki commit -m "Update manual" && git -C /tmp/wiki push

Add a new manual page to NAV below; the script stops if a page is missing from it.
"""
import re
import sys
from pathlib import Path

repo, out, slug, branch = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4]
manual = repo / "docs" / "manual"
IMAGES = f"https://raw.githubusercontent.com/{slug}/{branch}/docs/manual/images/"
SOURCE = f"https://github.com/{slug}/blob/{branch}/docs/manual/"

# Sidebar sections and wiki page names, in the manual's own navigation order (mkdocs.yml).
NAV = [
    (None, [("index.md", "Home", "Welcome"), ("getting-started.md", "Getting-Started", "Getting started")]),
    ("Comparing", [
        ("folder-compare.md", "Folder-Compare", "Folder Compare"),
        ("folder-sync.md", "Folder-Sync", "Folder Sync"),
        ("folder-merge.md", "Folder-Merge", "Folder Merge"),
        ("text-compare.md", "Text-Compare", "Text Compare"),
        ("text-merge.md", "Text-Merge", "Text Merge"),
        ("table-compare.md", "Table-Compare", "Table Compare"),
        ("hex-compare.md", "Hex-Compare", "Hex Compare"),
        ("picture-compare.md", "Picture-Compare", "Picture Compare"),
        ("editing-and-patches.md", "Editing-and-Patches", "Editing and patches"),
    ]),
    ("Working with CompareCraft", [
        ("sessions.md", "Sessions", "Sessions"),
        ("filters.md", "Filters", "Filters"),
        ("options.md", "Options", "Options"),
        ("settings-and-data.md", "Settings-and-Data", "Settings and data"),
        ("shortcuts.md", "Keyboard-Shortcuts", "Keyboard shortcuts"),
    ]),
    ("Automation", [
        ("command-line.md", "Command-Line", "Command line"),
        ("console.md", "Console-Program", "Console program (ccomp)"),
        ("scripting.md", "Scripting", "Scripting"),
        ("script-reference.md", "Script-Reference", "Script reference"),
        ("reports.md", "Reports", "Reports"),
    ]),
    (None, [("troubleshooting.md", "Troubleshooting", "Troubleshooting")]),
]
PAGE = {src: page for _, items in NAV for src, page, _ in items}

missing = sorted({p.name for p in manual.glob("*.md")} - PAGE.keys())
if missing:
    sys.exit(f"Manual pages missing from NAV: {missing}")

ADMONITION = re.compile(r'^!!! (\w+)(?: "([^"]*)")?\s*$')
ALERT = {"note": "NOTE", "tip": "TIP", "info": "NOTE", "warning": "WARNING", "danger": "CAUTION", "important": "IMPORTANT"}
LINK = re.compile(r"\]\(([^)\s#:]+\.md)(#[^)\s]*)?\)")  # relative links only (no scheme)
IMAGE = re.compile(r"\]\(images/([^)\s]+)\)")


def convert(text: str, source: str) -> str:
    lines = text.split("\n")
    out_lines: list[str] = []
    in_fence = False
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.lstrip().startswith(("```", "~~~")):
            in_fence = not in_fence
        m = None if in_fence else ADMONITION.match(line)
        if m:
            # "!!! tip "Title"" plus its 4-space indented body → a GitHub alert block.
            out_lines.append(f"> [!{ALERT.get(m.group(1).lower(), 'NOTE')}]")
            if m.group(2):
                out_lines.append(f"> **{m.group(2)}**")
                out_lines.append(">")
            i += 1
            while i < len(lines) and (lines[i].startswith("    ") or lines[i].strip() == ""):
                if lines[i].strip() == "" and (i + 1 >= len(lines) or not lines[i + 1].startswith("    ")):
                    break
                out_lines.append("> " + lines[i][4:] if lines[i].strip() else ">")
                i += 1
            continue
        out_lines.append(line)
        i += 1

    def link(mo: re.Match) -> str:
        target = mo.group(1)
        if target not in PAGE:
            sys.exit(f"{source}: link to unknown page {target}")
        return f"]({PAGE[target]}{mo.group(2) or ''})"

    in_fence = False
    for n, line in enumerate(out_lines):
        if line.lstrip("> ").startswith(("```", "~~~")):
            in_fence = not in_fence
        elif not in_fence:
            out_lines[n] = LINK.sub(link, IMAGE.sub(lambda mo: f"]({IMAGES}{mo.group(1)})", line))
    body = "\n".join(out_lines).rstrip() + "\n"
    # The wiki shows the page name as its title, so drop the duplicate top-level heading.
    body = re.sub(r"\A# [^\n]*\n+", "", body)
    return body


out.mkdir(parents=True, exist_ok=True)
for src, page in PAGE.items():
    text = (manual / src).read_text(encoding="utf-8")
    (out / f"{page}.md").write_text(convert(text, src), encoding="utf-8")

sidebar = ["**[CompareCraft Manual](Home)**", ""]
for section, items in NAV:
    sidebar += ["", f"**{section}**", ""] if section else [""]
    sidebar += [f"- [{title}]({page})" for _, page, title in items]
(out / "_Sidebar.md").write_text("\n".join(sidebar) + "\n", encoding="utf-8")
(out / "_Footer.md").write_text(
    f"This wiki is generated from the manual in [`docs/manual`]({SOURCE}). "
    "To change a page, edit the manual there; changes made here are overwritten on the next update.\n",
    encoding="utf-8",
)
print(f"Wrote {len(PAGE)} pages plus _Sidebar.md and _Footer.md to {out}")

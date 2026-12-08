import { test, expect } from "./fixtures";
import { join } from "node:path";
import type { Page } from "@playwright/test";

/** The first comparison starts the backend, so it can take a while. */
const LOAD_TIMEOUT_MS = 15000;

const view = (page: Page) => page.locator(".tab-view:visible");
const pane = (page: Page, side: number) => view(page).locator(".tpane").nth(side);
const status = (page: Page) => view(page).locator(".statusbar");

async function menu(page: Page, title: string, item: string, role: "menuitem" | "menuitemcheckbox" = "menuitem") {
  await page.locator(".menu-title", { hasText: title }).click();
  await page.getByRole(role, { name: item, exact: true }).click();
}

async function openText(page: Page, paths: string[]) {
  await page.goto(`/tests/ui/?spec=${encodeURIComponent(JSON.stringify({ kind: "text", paths }))}`);
  await expect(pane(page, 0).locator(".trow").first()).toBeVisible({ timeout: LOAD_TIMEOUT_MS });
}

test("file format grammar: comments are unimportant and syntax is highlighted", async ({ page, folders }) => {
  await folders.pair("g.py", "x = 1  # old note\nif y:\n    pass\n", "x = 1  # new note\nif y:\n    pass\n");
  await openText(page, [join(folders.left, "g.py"), join(folders.right, "g.py")]);
  await expect(status(page)).toContainText("Only unimportant differences");
  // The in-line difference ("old") splits the comment into pieces, each coloured as a comment.
  expect((await pane(page, 0).locator(".trow").first().locator(".syn-comment").allTextContents()).join("")).toBe("# old note");
  await expect(pane(page, 0).locator(".syn-keyword").first()).toHaveText("if");
  await expect(pane(page, 0).locator(".syn-number").first()).toHaveText("1");

  // Session Settings › Importance: comments become important.
  await menu(page, "Session", "Session Settings (Format & Importance)…", "menuitemcheckbox");
  await view(page).locator(".format-panel").getByLabel("Comments", { exact: true }).check();
  await expect(status(page)).toContainText("1 difference section");

  await menu(page, "View", "Syntax Highlighting", "menuitemcheckbox");
  await expect(view(page).locator(".syn-keyword")).toHaveCount(0);
});

test("Find & Replace replaces on the selected side and Next Edit finds the edited lines", async ({ page, folders }) => {
  await folders.pair("r.txt", "alpha foo\nbeta\ngamma foo\n", "alpha foo\nbeta\ngamma foo\n");
  await openText(page, [join(folders.left, "r.txt"), join(folders.right, "r.txt")]);
  await pane(page, 0).locator(".trow").first().locator(".ln").click();
  await page.keyboard.press("Control+h");
  await view(page).locator(".find-input").first().fill("fo+");
  await view(page).getByLabel("Regular expression").check();
  await view(page).locator(".replace-input").fill("bar");
  await view(page).getByRole("button", { name: "Replace All", exact: true }).click();
  await expect(status(page)).toContainText("Replaced 2 matches on the left side.");
  await expect(pane(page, 0).locator(".trow").first().locator(".tx")).toHaveText("alpha bar");
  await expect(pane(page, 1).locator(".trow").first().locator(".tx")).toHaveText("alpha foo");
  await expect(pane(page, 0).locator(".trow.edited")).toHaveCount(2);

  await pane(page, 0).locator(".trow").nth(1).locator(".ln").click();
  await page.keyboard.press("Alt+Shift+ArrowDown");
  await expect(pane(page, 0).locator(".trow.sel .tx")).toHaveText("gamma bar");
});

test("bookmarks, Hex Details and Alignment Details", async ({ page, folders }) => {
  await folders.pair("b.txt", "one\ntwo\nthree\nab\n", "one\ntwo\nthree\nacb\n");
  await openText(page, [join(folders.left, "b.txt"), join(folders.right, "b.txt")]);
  await pane(page, 0).locator(".trow").nth(1).locator(".ln").click();
  await page.keyboard.press("Control+F2");
  await expect(pane(page, 0).locator(".trow.bookmarked")).toHaveCount(1);
  await pane(page, 0).locator(".trow").nth(3).locator(".ln").click();
  await page.keyboard.press("Alt+PageDown");
  await expect(pane(page, 0).locator(".trow.sel .tx")).toHaveText("two");

  await pane(page, 0).locator(".trow").nth(3).locator(".ln").click();
  await menu(page, "View", "Hex Details", "menuitemcheckbox");
  await expect(view(page).locator(".details .hexd").first()).toContainText("61 62");
  await menu(page, "View", "Alignment Details", "menuitemcheckbox");
  // "ab" vs "acb": the left side has a gap where the right has "c".
  await expect(view(page).locator(".details .alignd").first().locator(".gap")).toHaveCount(1);
  await menu(page, "Search", "Clear Bookmarks");
  await expect(pane(page, 0).locator(".trow.bookmarked")).toHaveCount(0);
});

test("Tools › File Formats lists the built-in formats and edits masks", async ({ page }) => {
  await page.goto("/tests/ui/");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByText(/^File Formats/).click();
  const dialog = page.locator(".modal", { hasText: "File Formats" });
  await expect(dialog.locator(".formats-list option").first()).toHaveText("C/C++ (text)");
  await dialog.getByRole("button", { name: "Grammar", exact: true }).click();
  await expect(dialog.locator(".grammar-table tbody tr").first().locator("input").first()).toHaveValue("Comments");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

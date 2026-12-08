import { test, expect } from "./fixtures";
import { join } from "node:path";
import type { Page } from "@playwright/test";

const leftPane = (page: Page) => page.locator(".tab-view:visible .tpane").nth(0);
const rightPane = (page: Page) => page.locator(".tab-view:visible .tpane").nth(1);
const copiedText = (page: Page) => page.evaluate(() => (window as Window & { __comparecraftClipboard?: string[] }).__comparecraftClipboard ?? []);

async function captureClipboard(page: Page) {
  await page.addInitScript(() => {
    const target = window as Window & { __comparecraftClipboard?: string[] };
    target.__comparecraftClipboard = [];
    window.addEventListener("comparecraft-test-clipboard", (event) => target.__comparecraftClipboard?.push((event as CustomEvent<{ text: string }>).detail.text));
  });
}

async function open(page: Page, folders: { left: string; right: string; pair: (n: string, l: string, r: string) => Promise<void> }) {
  await folders.pair("select.txt", "one\ntwo\nthree\nfour\n", "ONE\nTWO\nTHREE\nfour\n");
  const path = (dir: string) => join(dir, "select.txt");
  await page.goto(`/tests/ui/?spec=${encodeURIComponent(JSON.stringify({ kind: "text", paths: [path(folders.left), path(folders.right)] }))}`);
  await expect(page.locator(".tab-view:visible .trow").first()).toBeVisible({ timeout: 15000 });
}

/** Drags across the first `lines` rows of the right pane, from their first character. */
async function dragRight(page: Page, lines: number) {
  const pane = rightPane(page);
  const start = await pane.locator(".trow").nth(0).locator(".tx").boundingBox();
  const end = await pane.locator(".trow").nth(lines - 1).locator(".tx").boundingBox();
  expect(start && end).toBeTruthy();
  await page.mouse.move(start!.x + 2, start!.y + start!.height / 2);
  await page.mouse.down();
  // A drag inside one line still has to move over some text to select anything.
  await page.mouse.move(end!.x + (lines > 1 ? 2 : 40), end!.y + end!.height / 2, { steps: 8 });
  await page.mouse.up();
}

test("Ctrl+A selects and copies only the active pane", async ({ page, folders }) => {
  await captureClipboard(page);
  await open(page, folders);
  const left = leftPane(page);
  const right = rightPane(page);

  // The line number selects without opening the line editor, where Ctrl+A would select only that line.
  await right.locator(".trow .ln").first().click();
  await page.keyboard.press("Control+a");
  await expect(right.locator(".trow.rsel")).toHaveCount(4);
  await expect(left.locator(".trow.rsel")).toHaveCount(0);
  await page.keyboard.press("Control+c");
  await expect.poll(() => copiedText(page)).toEqual(["ONE\nTWO\nTHREE\nfour"]);

  // The line number selects without opening the line editor, where Ctrl+A would select only that line.
  await left.locator(".trow .ln").first().click();
  await page.keyboard.press("Control+a");
  await expect(left.locator(".trow.rsel")).toHaveCount(4);
  await expect(right.locator(".trow.rsel")).toHaveCount(0);
  await page.keyboard.press("Control+c");
  await expect.poll(() => copiedText(page)).toEqual(["ONE\nTWO\nTHREE\nfour", "one\ntwo\nthree\nfour"]);
});

test("an inactive text tab ignores selection changes elsewhere in the app", async ({ page, folders }) => {
  await open(page, folders);
  // The active tab has a text selection within one line of the right pane: that line is the caret line.
  await dragRight(page, 1);
  await expect(rightPane(page).locator(".trow.kb-target")).toHaveCount(1);

  // Open a second text tab; it becomes active while the original stays mounted but hidden.
  await folders.pair("other.txt", "alpha\nbeta\n", "ALPHA\nBETA\n");
  await page.evaluate((paths) => window.dispatchEvent(new CustomEvent("comparecraft-test-event", {
    detail: { name: "launch", payload: { kind: "text", paths, titles: [null, null], readOnly: [false, false], filters: null } },
  })), [join(folders.left, "other.txt"), join(folders.right, "other.txt")]);
  await expect(page.locator(".tab-view:visible .trow").first()).toHaveText(/alpha|ALPHA/);

  // Selecting text in the new tab must not change the hidden tab's line selection.
  const other = page.locator(".tab-view:visible .tpane").nth(1);
  await dragRight(page, 2);
  await expect(other.locator(".trow.rsel")).toHaveCount(2);

  // Switch back: the first tab still has its caret line on the right and no line selection.
  await page.locator(".tab").filter({ hasText: "select.txt" }).click();
  await expect(rightPane(page).locator(".trow.kb-target")).toHaveCount(1);
  await expect(rightPane(page).locator(".trow.rsel")).toHaveCount(0);
});

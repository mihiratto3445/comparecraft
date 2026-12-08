import { test, expect } from "./fixtures";
import { join } from "node:path";
import type { Page } from "@playwright/test";

/** The first comparison starts the backend, so it can take a while. */
const LOAD_TIMEOUT_MS = 15000;

const view = (page: Page) => page.locator(".tab-view:visible");

async function check(page: Page, title: string, item: string) {
  await page.locator(".menu-title", { hasText: title }).click();
  await page.getByRole("menuitemcheckbox", { name: item, exact: true }).click();
}

test("Text Merge display filters, Hide Center Pane, Detached Output and Replace in Output", async ({ page, folders }) => {
  // Left changes b, right changes d, both change f differently (a conflict).
  await folders.pair("m.txt", "a\nB\nc\nd\ne\nF1\n", "a\nb\nc\nD\ne\nF2\n");
  await folders.pair("base.txt", "a\nb\nc\nd\ne\nf\n", "");
  const paths = [join(folders.left, "m.txt"), join(folders.right, "m.txt"), join(folders.left, "base.txt")];
  await page.goto(`/tests/ui/?spec=${encodeURIComponent(JSON.stringify({ kind: "merge", paths }))}`);
  const top = view(page).locator(".mtop");
  await expect(top.locator(".mrow").first()).toBeVisible({ timeout: LOAD_TIMEOUT_MS });

  await check(page, "View", "Show Conflicts");
  await expect(top.locator(".mrow.ck-conflict")).toHaveCount(1);
  await expect(top.locator(".mrow:not(.ck-conflict)")).toHaveCount(0);
  await check(page, "View", "Show Left Changes");
  await expect(top.locator(".mrow")).toHaveCount(1);
  await expect(top.locator(".mrow.ck-left")).toHaveCount(1);
  await check(page, "View", "Show Context");
  await expect(top.locator(".mrow.ck-stable").first()).toBeVisible();
  await check(page, "View", "Show All");

  await check(page, "View", "Hide Center Pane");
  await expect(top.locator(".mrow").first().locator(".mcell")).toHaveCount(2);
  await check(page, "View", "Detached Output Pane");
  await expect(view(page).locator(".merge-output.detached")).toBeVisible();

  await page.keyboard.press("Control+h");
  await view(page).locator(".find-input").first().fill("B");
  await view(page).getByLabel("Match case").check();
  await view(page).locator(".replace-input").fill("Q");
  await view(page).getByRole("button", { name: "Replace All", exact: true }).click();
  await expect(view(page).locator(".mbottom")).toContainText("Q");
  await expect(view(page).locator(".mbottom .orow").filter({ hasText: /^\d*B$/ })).toHaveCount(0);
});

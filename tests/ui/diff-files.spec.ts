import { test, expect, folderTab } from "./fixtures";

test("Next Difference Files moves a file view to the next differing file of its folder comparison", async ({ page, folders }) => {
  // Sizes differ, so the folder comparison marks a.txt and c.txt as different.
  await folders.pair("a.txt", "one\n", "uno!\n");
  await folders.pair("b.txt", "same\n", "same\n");
  await folders.pair("c.txt", "two\n", "dos!!\n");
  await folders.open(page);
  await page.locator(".frow").filter({ hasText: "a.txt" }).dblclick();
  const view = page.locator(".tab-view:visible");
  await expect(view.locator(".tpane").first().locator(".trow").first()).toContainText("one", { timeout: 15000 });

  await page.keyboard.press("Shift+Control+n");
  await expect(view.locator(".tpane").first().locator(".trow").first()).toContainText("two");
  await page.keyboard.press("Shift+Control+n");
  await expect(view.locator(".statusbar")).toContainText("No more differing files below.");
  await page.keyboard.press("Shift+Control+p");
  await expect(view.locator(".tpane").first().locator(".trow").first()).toContainText("one");
  await expect(folderTab(page)).toBeVisible();
});

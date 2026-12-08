import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";
import type { Session } from "../../src/api";

const DAY_MS = 86_400_000;
const THREE_DAYS = 3;
/** A text comparison has a left and a right pane. */
const TEXT_PANES = 2;

/** Opens Home with these sessions in the page-local session store (see tests/ui/main.tsx). */
async function openHome(page: Page, sessions: Session[]) {
  await page.addInitScript((seed) => {
    (window as Window & { __comparecraftSessions?: unknown }).__comparecraftSessions = seed;
  }, sessions);
  await page.goto("/tests/ui/");
  await expect(page.locator(".home")).toBeVisible();
}

const tree = (page: Page) => page.getByRole("tree", { name: "Sessions" });
const row = (page: Page, name: string) => tree(page).getByRole("button", { name, exact: true });
const openTabs = (page: Page) => page.locator(".tab:not(.home-tab)");

function seed(): Session[] {
  const now = Date.now();
  const session = (id: string, name: string, kind: Session["kind"], age: number, saved: boolean, paths: string[]): Session =>
    ({ id, name, kind, paths, options: {}, modified: now - age * DAY_MS, saved });
  return [
    session("a", "alpha <--> beta", "folder", THREE_DAYS, false, ["/work/alpha", "/work/beta"]),
    session("b", "notes.txt <--> notes.txt", "text", 0, false, ["/l/notes.txt", "/r/notes.txt"]),
    session("c", "Release check", "folder", THREE_DAYS, true, ["/srv/v1", "/srv/v2"]),
  ];
}

test("the sessions tree groups saved and auto-saved sessions by age", async ({ page }) => {
  await openHome(page, seed());
  await expect(tree(page).getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  await expect(row(page, "Release check")).toBeVisible();
  await expect(tree(page).getByRole("button", { name: "Today", exact: true })).toBeVisible();
  await expect(tree(page).getByRole("button", { name: "3 days ago", exact: true })).toBeVisible();
  await expect(row(page, "alpha <--> beta")).toBeVisible();
  // New starts collapsed and lists every comparison type when opened.
  await expect(row(page, "Hex Compare")).toHaveCount(0);
  await tree(page).getByRole("button", { name: "New", exact: true }).click();
  await expect(row(page, "Hex Compare")).toBeVisible();
});

test("selecting a session shows its paths, and Open opens it", async ({ page }) => {
  await openHome(page, seed());
  const detail = page.getByRole("region", { name: "Selected session" });
  await expect(detail).toHaveCount(0);
  await row(page, "alpha <--> beta").click();
  await expect(detail).toContainText("alpha <--> beta");
  await expect(detail).toContainText("/work/alpha");
  await expect(detail).toContainText("/work/beta");
  await detail.getByRole("button", { name: "Open", exact: true }).click();
  await expect(openTabs(page)).toHaveCount(1);
});

test("Edit renames the selected session", async ({ page }) => {
  await openHome(page, seed());
  await row(page, "Release check").click();
  await page.getByRole("region", { name: "Selected session" }).getByRole("button", { name: "Edit", exact: true }).click();
  const prompt = page.locator(".modal").filter({ hasText: "Edit Session" });
  await prompt.getByLabel("Session name:").fill("Release v2 check");
  await prompt.getByRole("button", { name: "OK", exact: true }).click();
  await expect(row(page, "Release v2 check")).toBeVisible();
  await expect(row(page, "Release check")).toHaveCount(0);
});

test("search filters the tree and minus deletes the selected session", async ({ page }) => {
  await openHome(page, seed());
  await page.getByRole("searchbox", { name: "Search sessions" }).fill("notes");
  await expect(row(page, "notes.txt <--> notes.txt")).toBeVisible();
  await expect(row(page, "alpha <--> beta")).toHaveCount(0);
  await row(page, "notes.txt <--> notes.txt").click();
  await page.getByRole("button", { name: "Delete session" }).click();
  await expect(row(page, "notes.txt <--> notes.txt")).toHaveCount(0);
});

test("clicking a comparison icon opens an empty comparison of that kind", async ({ page }) => {
  await openHome(page, []);
  await page.locator(".kind-grid").getByRole("button", { name: "Text Compare" }).click();
  await expect(openTabs(page)).toHaveCount(1);
  await expect(page.locator(".tab-view:visible .tpane")).toHaveCount(TEXT_PANES);
});

test("a session exports to a file and imports back, asking before it replaces one", async ({ page }) => {
  const exported: { path: string; sessionIds: string[] }[] = [];
  const shared: Session = { id: "shared", name: "From a colleague", kind: "folder", paths: ["/team/a", "/team/b"], options: {}, modified: 1, saved: false };
  await page.route("**/test-invoke", (route) => {
    const { cmd, args } = route.request().postDataJSON();
    if (cmd === "export_settings") {
      exported.push({ path: args.path, sessionIds: args.sessionIds });
      return route.fulfill({ json: null });
    }
    if (cmd === "read_settings_file") return route.fulfill({ json: { settings: null, sessions: [shared] } });
    return route.continue();
  });
  const asked: string[] = [];
  await page.exposeFunction("recordAsk", (text: string) => asked.push(text));
  await page.addInitScript(() => {
    window.addEventListener("comparecraft-test-ask", (e) => void (window as unknown as { recordAsk: (t: string) => void }).recordAsk((e as CustomEvent).detail.text));
    (window as Window & { __comparecraftDialogPath?: string }).__comparecraftDialogPath = "/tmp/shared-session.json";
  });
  await openHome(page, seed());

  await row(page, "Release check").click();
  await page.getByRole("button", { name: "Export…", exact: true }).click();
  await expect.poll(() => exported).toEqual([{ path: "/tmp/shared-session.json", sessionIds: ["c"] }]);

  // A new session is added without asking, as a saved session, and selected.
  await page.getByRole("button", { name: "Import session", exact: true }).click();
  await expect(row(page, "From a colleague")).toBeVisible();
  await expect(page.getByRole("region", { name: "Selected session" })).toContainText("From a colleague");
  expect(asked).toEqual([]);

  // Importing it again asks before replacing it.
  await page.getByRole("button", { name: "Import session", exact: true }).click();
  await expect.poll(() => asked).toEqual(["Replace the existing session(s) From a colleague?"]);
});

test("an auto-saved Hex Compare of two .deb files reopens as a folder compare; a saved one stays hex", async ({ page }) => {
  const hex = (id: string, name: string, saved: boolean): Session =>
    ({ id, name, kind: "hex", paths: ["/dl/a_amd64.deb", "/dl/b_amd64.deb"], options: {}, modified: Date.now(), saved });
  await openHome(page, [hex("old", "old debs", false), hex("kept", "kept debs", true)]);
  await row(page, "old debs").dblclick();
  await expect(openTabs(page).last()).toContainText(/folder compare/i);
  await page.locator(".home-tab").click();
  await row(page, "kept debs").dblclick();
  await expect(openTabs(page).last()).toContainText(/hex compare/i);
});

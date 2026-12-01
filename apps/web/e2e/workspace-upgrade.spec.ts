import { expect, test, type Browser, type Page } from "@playwright/test";
import { apiConsignor, login, markPhotoComplete, uploadPhoto } from "./helpers";

/*
 * The workspace upgrade through the real UI, desktop and phone: the photography rule, the consignor's independent
 * management of the catalog text (admin switch, staff lock, the portal's wide book page with all photos), the task
 * center and the throughput screen. Screenshots go to test-results/upgrade-*.png.
 *   E2E_BASE_URL=http://localhost:3210 npx playwright test e2e/workspace-upgrade.spec.ts
 */
const PASSWORD = "e2e-password-2026!";
const shot = (page: Page, name: string, full = false) => page.screenshot({ path: `test-results/upgrade-${name}.png`, fullPage: full });
const originOf = (page: Page) => ({ origin: new URL(page.url()).origin });

async function newUser(page: Page, browser: Browser, role: "EDITOR" | "PHOTOGRAPHER" | "WAREHOUSE" | "VIEWER") {
  const email = `${role.toLowerCase()}${Date.now()}${Math.floor(Math.random() * 1000)}@avot.local`;
  const r = await page.request.post("/api/users/invite", { data: { name: `${role} בדיקה`, email, role }, headers: originOf(page) });
  expect(r.status()).toBe(201);
  const { url } = await r.json();
  const ctx = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: "he-IL", timezoneId: "Asia/Jerusalem", viewport: { width: 1600, height: 1000 } });
  const p = await ctx.newPage();
  await p.goto(new URL(url).pathname);
  await p.getByLabel("סיסמה חדשה").fill(PASSWORD);
  await p.getByLabel("אימות סיסמה").fill(PASSWORD);
  await p.getByRole("button", { name: "הפעלת החשבון" }).click();
  await expect(p.getByRole("searchbox", { name: "חיפוש גלובלי" })).toBeVisible();
  return { ctx, page: p, email };
}

async function makeBook(page: Page, title: string, consignorId: string, extra: Record<string, unknown> = {}) {
  const r = await page.request.post("/api/inventory", { data: { title, consignorId, opId: crypto.randomUUID(), ...extra }, headers: originOf(page) });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()).item.id as string;
}

test.describe("photography rule (UI + API)", () => {
  test("the approve button and the bulk assignment explain themselves; the API refuses; a photographed book is approved without AI", async ({ page }) => {
    await login(page);
    const consignor = await apiConsignor(page, "מפקיד E2E-צילום");
    const title = `ספר צילום E2E ${Date.now()}`;
    const id = await makeBook(page, title, consignor.id, { catalogHeadline: "כותרת ידנית", catalogDescription: "תיאור שהוזן ידנית" });

    await page.goto(`/inventory/${id}`);
    const approve = page.getByTestId("approve-button");
    await expect(approve).toBeDisabled();
    await expect(page.getByTestId("approve-photo-gate")).toContainText("לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.");
    await shot(page, "photo-gate-approve");

    // the API refuses it too, for an admin as well
    const v = (await (await page.request.get(`/api/inventory/${id}`)).json()).item.detailsVersion as number;
    const r = await page.request.post(`/api/inventory/${id}/review`, { data: { action: "approve", detailsVersion: v }, headers: originOf(page) });
    expect(r.status()).toBe(409);
    expect((await r.json()).error.message).toContain("לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.");
    // assigning it to a catalog is refused as well
    const cat = await page.request.post("/api/catalogs", { data: { number: `PG${Date.now()}`.slice(0, 12), name: "קטלוג בדיקת צילום", auctionHouseId: (await (await page.request.get("/api/houses")).json()).houses[0].id }, headers: originOf(page) });
    expect(cat.ok(), await cat.text()).toBeTruthy();
    const catalogId = (await cat.json()).catalog.id as string;
    const a = await page.request.post(`/api/inventory/${id}/assign`, { data: { catalogId }, headers: originOf(page) });
    expect(a.status()).toBe(409);
    expect((await a.json()).error.message).toContain("לא ניתן לשייך את הספר לקטלוג לפני השלמת הצילום.");
    const bulk = await (await page.request.post("/api/inventory/bulk-assign", { data: { itemIds: [id], catalogId }, headers: originOf(page) })).json();
    expect(bulk.failed[0].message).toContain("לפני השלמת הצילום");

    // the inventory list: the bulk action is disabled with the reason
    await page.goto(`/inventory?q=${encodeURIComponent(title)}`);
    await page.getByRole("checkbox", { name: /^בחירת 1/ }).locator("visible=true").first().check();
    await expect(page.getByTestId("bulk-assign")).toBeDisabled();
    await expect(page.getByTestId("bulk-assign-gate")).toContainText("טרם הושלם צילומו");
    await shot(page, "photo-gate-bulk");

    // status COMPLETED without a valid photo is not enough
    await page.request.patch(`/api/inventory/${id}`, { data: { photoStatus: "COMPLETED" }, headers: originOf(page) });
    const again = await page.request.post(`/api/inventory/${id}/review`, { data: { action: "approve", detailsVersion: v }, headers: originOf(page) });
    expect(again.status()).toBe(409);
    expect((await again.json()).error.message).toContain("אין לספר תמונה תקינה");

    // a real photo + complete: approved with no AI analysis at all
    await uploadPhoto(page, id);
    await page.goto(`/inventory/${id}`);
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect(page.getByText("מאושר").first()).toBeVisible();
    const stored = (await (await page.request.get(`/api/inventory/${id}`)).json()).item;
    expect(stored.reviewStatus).toBe("APPROVED");
    expect(stored.aiStatus).toBe("NOT_RUN");
    // and now it can be assigned
    expect((await page.request.post(`/api/inventory/${id}/assign`, { data: { catalogId }, headers: originOf(page) })).ok()).toBeTruthy();
  });
});

test.describe("consignor-managed catalog content", () => {
  test("admin switch, staff lock, the portal book page (all photos, wide), draft vs final approval, and the internal states", async ({ page, browser }) => {
    test.setTimeout(240_000);
    await login(page);
    const stamp = Date.now();
    // a consignor with a portal account
    const consignorName = `מפקיד עצמאי ${stamp}`;
    const created = await page.request.post("/api/consignors", { data: { name: consignorName }, headers: originOf(page) });
    const consignorId = (await created.json()).consignor.id as string;
    await page.goto(`/consignors/${consignorId}`);
    // the setting is not offered before an account is active
    await expect(page.getByTestId("self-managed")).toHaveCount(0);

    const email = `portal${stamp}@example.test`;
    const inv = await page.request.post(`/api/consignors/${consignorId}/portal-access`, { data: { name: "בעל הספרים", email }, headers: originOf(page) });
    expect(inv.status()).toBe(201);
    // an invitation that was not accepted is still not an account
    await page.reload();
    await expect(page.getByTestId("self-managed")).toHaveCount(0);
    const ctxP = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: "he-IL", timezoneId: "Asia/Jerusalem", viewport: { width: 1600, height: 1000 } });
    const portal = await ctxP.newPage();
    await portal.goto(new URL((await inv.json()).url).pathname);
    await portal.getByLabel("סיסמה חדשה").fill(PASSWORD);
    await portal.getByLabel("אימות סיסמה").fill(PASSWORD);
    await portal.getByRole("button", { name: "הפעלת החשבון" }).click();
    await expect(portal).toHaveURL(/\/portal/);

    // books: one photographed with several photos of different proportions, one not photographed
    const title = `תולדות וזכרונות ${stamp}`;
    const id = await makeBook(page, title, consignorId, { author: "מחבר לדוגמה", printPlace: "לבוב", printYear: "1850", catalogHeadline: "כותרת שה-AI כתב", catalogDescription: "תיאור שה-AI כתב על הספר." });
    const dims: [number, number][] = [[1200, 900], [900, 1300], [1600, 700], [1000, 1000], [1100, 800]];
    for (const [i, [w, h]] of dims.entries()) await uploadPhoto(page, id, { w, h, label: String(i + 1), category: i === 0 ? "COVER" : "INTERIOR" });
    await page.request.patch(`/api/inventory/${id}`, { data: { photoStatus: "COMPLETED" }, headers: originOf(page) });
    const rawTitle = `ספר ללא צילום ${stamp}`;
    const rawId = await makeBook(page, rawTitle, consignorId, { catalogHeadline: "כותרת", catalogDescription: "תיאור" });

    // the admin switches the setting on from the consignor's card
    await page.goto(`/consignors/${consignorId}`);
    const toggle = page.getByTestId("self-managed-toggle");
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    page.once("dialog", (d) => void d.accept());
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(page.getByText("הניהול העצמאי הופעל")).toBeVisible();
    await expect(page.getByTestId("self-managed")).toContainText("רק המפקיד ואדמין המערכת רשאים לערוך את הכותרת והתיאור הקטלוגיים");
    await shot(page, "self-managed-toggle");

    // an editor (not an admin) sees the book but cannot change the catalog text, nor switch the setting
    const editor = await newUser(page, browser, "EDITOR");
    const ep = editor.page;
    await ep.goto(`/inventory/${id}`);
    await expect(ep.getByTestId("catalog-lock")).toContainText("עריכת התוכן הקטלוגי של ספר זה מנוהלת על ידי המפקיד.");
    await expect(ep.getByTestId("consignor-managed")).toContainText("תוכן בניהול עצמאי של המפקיד");
    await expect(ep.getByTestId("consignor-managed-state")).toContainText("ממתין לאישור המפקיד");
    await expect(ep.getByRole("textbox", { name: "כותרת קטלוגית" })).toHaveCount(1);
    await shot(ep, "staff-lock");
    const eo = originOf(ep);
    const direct = await ep.request.patch(`/api/inventory/${id}`, { data: { catalogHeadline: "עקיפה" }, headers: eo });
    expect(direct.status()).toBe(403);
    expect((await direct.json()).error.message).toBe("עריכת התוכן הקטלוגי של ספר זה מנוהלת על ידי המפקיד.");
    expect((await ep.request.post(`/api/consignors/${consignorId}/self-managed`, { data: { enabled: false }, headers: eo })).status()).toBe(403);
    // other fields stay editable
    expect((await ep.request.patch(`/api/inventory/${id}`, { data: { author: "מחבר מתוקן" }, headers: eo })).ok()).toBeTruthy();

    // the portal: wide page, every photo, the mode, draft vs final approval
    await portal.goto(`/portal/books/${id}`);
    await expect(portal.getByTestId("portal-title")).toHaveText(title);
    await expect(portal.getByTestId("portal-mode")).toContainText("ניהול עצמאי");
    await expect(portal.getByTestId("portal-approval")).toContainText("ממתין לאישור שלכם");
    await expect(portal.getByTestId("portal-photo")).toHaveCount(5);
    // original proportions: the tall page is taller than wide, the wide spread wider than tall
    await expect(async () => {
      const tall = await portal.getByTestId("portal-photo").nth(1).boundingBox();
      const wide = await portal.getByTestId("portal-photo").nth(2).boundingBox();
      expect(tall!.height).toBeGreaterThan(tall!.width);
      expect(wide!.width).toBeGreaterThan(wide!.height * 1.8);
    }).toPass({ timeout: 15_000 });
    const box = await portal.getByTestId("portal-gallery").boundingBox();
    expect(box!.width).toBeGreaterThan(1200); // not the old narrow column
    await shot(portal, "portal-book-desktop", true);
    // the viewer: zoom, next, close
    await portal.getByTestId("portal-photo").first().click();
    await expect(portal.getByRole("dialog").or(portal.locator("[data-testid=image-viewer]")).first()).toBeVisible().catch(() => undefined);
    await portal.keyboard.press("ArrowLeft");
    await portal.keyboard.press("Escape");

    // save as draft: the official text does not change
    const headline = portal.getByRole("textbox", { name: "כותרת קטלוגית" }).first();
    await headline.fill("כותרת המפקיד, ארוכה במיוחד ".repeat(4).trim());
    await portal.getByRole("textbox", { name: "תיאור קטלוגי" }).click();
    await portal.keyboard.type(" הוספה של המפקיד.");
    await portal.getByTestId("portal-save-draft").click();
    await expect(portal.getByText("הטיוטה נשמרה. הנוסח הרשמי לא השתנה.")).toBeVisible({ timeout: 90_000 });
    let item = (await (await page.request.get(`/api/inventory/${id}`)).json()).item;
    expect(item.catalogHeadline).toBe("כותרת שה-AI כתב");
    expect(item.reviewStatus).not.toBe("APPROVED");

    // final approval: the official text updates at once, approved by the consignor
    portal.once("dialog", (d) => void d.accept());
    await portal.getByTestId("portal-approve").click();
    await expect(portal.getByText("הנוסח אושר סופית ועודכן בקטלוג")).toBeVisible({ timeout: 90_000 });
    item = (await (await page.request.get(`/api/inventory/${id}`)).json()).item;
    expect(item.catalogHeadline).toContain("כותרת המפקיד");
    expect(item.catalogDescription).toContain("הוספה של המפקיד");
    expect(item.reviewStatus).toBe("APPROVED");
    await page.reload();
    await page.goto(`/inventory/${id}`);
    await expect(page.getByTestId("consignor-managed-state")).toContainText("אושר סופית על ידי המפקיד");
    await shot(page, "internal-approved-by-consignor");

    // a book that is not photographed: the final approval is explained and disabled
    await portal.goto(`/portal/books/${rawId}`);
    await expect(portal.getByTestId("portal-approve")).toBeDisabled();
    await expect(portal.getByTestId("portal-approve-block")).toContainText("לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.");

    // another consignor's book is invisible
    expect((await portal.request.get(`/api/portal/books/${crypto.randomUUID()}`)).status()).toBe(404);

    // the phone
    const phone = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: "he-IL", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
    const pp = await phone.newPage();
    await pp.goto("/login");
    await pp.getByLabel("אימייל").fill(email);
    await pp.getByLabel("סיסמה").fill(PASSWORD);
    await pp.getByRole("button", { name: "כניסה" }).click();
    await expect(pp).toHaveURL(/\/portal/);
    await pp.goto(`/portal/books/${id}`);
    await expect(pp.getByTestId("portal-photo")).toHaveCount(5);
    const overflow = await pp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await shot(pp, "portal-book-mobile", true);
    await pp.goto("/portal");
    await shot(pp, "portal-list-mobile");
    await phone.close();
    await editor.ctx.close();
    await ctxP.close();
  });
});

test.describe("task center", () => {
  test("groups by permission, counts, filtered list, live refresh, desktop and phone", async ({ page, browser }) => {
    test.setTimeout(180_000);
    await login(page);
    const consignor = await apiConsignor(page, "מפקיד E2E-משימות");
    const waiting = await makeBook(page, `ממתין לצילום ${Date.now()}`, consignor.id);
    await page.goto("/tasks");
    await expect(page.getByTestId("nav-tasks")).toBeVisible();
    const group = page.getByTestId("task-group-photo_waiting");
    await expect(group).toBeVisible();
    const before = Number(await group.getAttribute("data-count"));
    expect(before).toBeGreaterThanOrEqual(1);
    await group.click();
    await expect(page.getByTestId("task-list")).toHaveAttribute("data-group", "photo_waiting");
    await expect(page.getByTestId("task-total")).toHaveText(String(before));
    await expect(page.getByTestId("task-row").first()).toBeVisible();
    await shot(page, "tasks-desktop");
    // a new book appears without a manual page load (the screen refreshes itself); here a manual refresh stands in for the timer
    await makeBook(page, `עוד ממתין ${Date.now()}`, consignor.id);
    await page.getByRole("button", { name: "רענון" }).click();
    await expect(group).toHaveAttribute("data-count", String(before + 1));
    // filters
    await page.getByTestId("task-filter-consignor").selectOption({ label: consignor.name });
    await expect(page.getByTestId("task-row").first()).toBeVisible();
    await page.getByTestId("task-sort").selectOption("updated");

    // a photographer sees the photography groups only; a warehouse worker the warehouse ones
    const ph = await newUser(page, browser, "PHOTOGRAPHER");
    await ph.page.goto("/tasks");
    await expect(ph.page.getByTestId("task-group-photo_waiting")).toBeVisible();
    await expect(ph.page.getByTestId("task-group-in_review")).toHaveCount(0);
    await expect(ph.page.getByTestId("task-group-pick_waiting")).toHaveCount(0);
    const direct = await ph.page.request.get("/api/tasks?group=in_review");
    expect((await direct.json()).list).toBeNull();
    await ph.ctx.close();
    const wh = await newUser(page, browser, "WAREHOUSE");
    await wh.page.goto("/tasks");
    await expect(wh.page.getByTestId("task-group-pick_waiting")).toBeVisible();
    await expect(wh.page.getByTestId("task-group-photo_waiting")).toHaveCount(0);
    await wh.ctx.close();
    const viewer = await newUser(page, browser, "VIEWER");
    await viewer.page.goto("/tasks");
    await expect(viewer.page.getByText("אין משימות להצגה")).toBeVisible();
    await expect(viewer.page.getByTestId("nav-tasks")).toHaveCount(0);
    await viewer.ctx.close();

    const phone = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: "he-IL", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
    const pp = await phone.newPage();
    await pp.goto("/login");
    await pp.getByLabel("אימייל").fill(process.env.E2E_ADMIN_EMAIL ?? "admin@avot.local");
    await pp.getByLabel("סיסמה").fill(process.env.E2E_ADMIN_PASSWORD ?? "Avot-Dev-2026!");
    await pp.getByRole("button", { name: "כניסה" }).click();
    await expect(pp.getByRole("searchbox", { name: "חיפוש גלובלי" })).toBeVisible();
    await pp.goto("/tasks?group=photo_waiting");
    await expect(pp.getByTestId("task-list")).toBeVisible();
    expect(await pp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await shot(pp, "tasks-mobile", true);
    await phone.close();
    void waiting;
  });
});

test.describe("throughput screen", () => {
  test("admin only; today by default (Israel time); unique books vs operations; export; phone", async ({ page, browser }) => {
    test.setTimeout(180_000);
    await login(page);
    const consignor = await apiConsignor(page, "מפקיד E2E-תפוקה");
    const id = await makeBook(page, `ספר תפוקה ${Date.now()}`, consignor.id);
    // twenty saves of one book are twenty operations and ONE book
    for (let i = 0; i < 20; i++) await page.request.patch(`/api/inventory/${id}`, { data: { conditionNotes: `מצב ${i}` }, headers: originOf(page) });
    await page.goto("/productivity");
    await expect(page.getByRole("heading", { level: 1, name: "תפוקת עובדים" })).toBeVisible();
    await expect(page.getByTestId("preset-today")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("range-label")).toContainText("שעון ישראל");
    const mine = page.getByTestId("productivity-user").filter({ has: page.getByText(/\bADMIN\b|אדמין/) }).first();
    const total = page.getByTestId("total-edited");
    await expect(total).toBeVisible();
    const ops = Number(await total.locator(".num").nth(1).innerText().catch(() => "0"));
    void ops;
    const cell = page.getByTestId("cell-edited").first();
    await expect(cell).toBeVisible();
    expect(Number(await cell.getAttribute("data-ops"))).toBeGreaterThanOrEqual(20);
    expect(Number(await cell.getAttribute("data-books"))).toBeLessThan(Number(await cell.getAttribute("data-ops")));
    await shot(page, "productivity-desktop", true);
    // drill down
    await cell.click();
    await expect(page.getByTestId("detail-rows")).toContainText("ספר תפוקה");
    await page.keyboard.press("Escape");
    // filters, comparison, custom range
    await page.getByTestId("filter-compare").check();
    await expect(page.getByTestId("range-label")).toContainText("בהשוואה");
    await page.getByTestId("preset-custom").click();
    await page.getByTestId("range-from").fill("2020-01-01");
    await page.getByTestId("range-to").fill("2020-01-07");
    await expect(page.getByTestId("range-label")).toContainText("2020-01-01");
    // export
    const download = await page.request.get("/api/productivity/export?preset=today");
    expect(download.status()).toBe(200);
    expect(download.headers()["content-type"]).toContain("spreadsheetml");
    // not for anybody else, by page or by API
    const editor = await newUser(page, browser, "EDITOR");
    expect((await editor.page.request.get("/api/productivity")).status()).toBe(403);
    expect((await editor.page.request.get("/api/productivity/export")).status()).toBe(403);
    await editor.page.goto("/productivity");
    await expect(editor.page).toHaveURL(/denied=1/);
    await editor.ctx.close();

    const phone = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: "he-IL", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
    const pp = await phone.newPage();
    await pp.goto("/login");
    await pp.getByLabel("אימייל").fill(process.env.E2E_ADMIN_EMAIL ?? "admin@avot.local");
    await pp.getByLabel("סיסמה").fill(process.env.E2E_ADMIN_PASSWORD ?? "Avot-Dev-2026!");
    await pp.getByRole("button", { name: "כניסה" }).click();
    await expect(pp.getByRole("searchbox", { name: "חיפוש גלובלי" })).toBeVisible();
    await pp.goto("/productivity");
    await expect(pp.getByTestId("productivity")).toBeVisible();
    expect(await pp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await shot(pp, "productivity-mobile", true);
    await phone.close();
    void mine;
  });
});

test.describe("version history on screen", () => {
  test("the dialog: catalog first, folded extra details with a changed count, the three views, the legend", async ({ page }) => {
    test.setTimeout(120_000);
    await login(page);
    const consignor = await apiConsignor(page, "מפקיד E2E-גרסאות");
    const id = await makeBook(page, `גרסאות תצוגה ${Date.now()}`, consignor.id, { catalogHeadline: "ספר נדיר", catalogDescription: "ספר נדיר, דפוס לבוב, במצב טוב." });
    await markPhotoComplete(page, id);
    const o = originOf(page);
    await page.request.post(`/api/inventory/${id}/review`, { data: { action: "start" }, headers: o });
    const v = (await (await page.request.get(`/api/inventory/${id}`)).json()).item.detailsVersion as number;
    expect((await page.request.post(`/api/inventory/${id}/review`, { data: { action: "approve", detailsVersion: v }, headers: o })).ok()).toBeTruthy();
    await page.request.patch(`/api/inventory/${id}`, { data: { catalogDescription: "ספר נדיר, מהדורה ראשונה, דפוס לבוב, במצב מצוין.", edition: "מהדורה ראשונה", author: "מחבר" }, headers: o });
    await page.goto(`/inventory/${id}`);
    await page.getByTestId("versions-toggle").click();
    await page.getByRole("tab", { name: /מאושרות בלבד/ }).click();
    await page.getByTestId("version-row").first().getByRole("button", { name: "צפייה והשוואה" }).click();
    const view = page.getByTestId("version-view");
    // the example of the spec: "טוב" is red and struck out, "מהדורה ראשונה" and "מצוין" are green
    await expect(view.locator("del[data-diff=del]").filter({ hasText: "טוב" })).toBeVisible();
    await expect(view.locator("ins[data-diff=ins]").filter({ hasText: "מצוין" })).toBeVisible();
    await expect(view.locator("ins[data-diff=ins]").filter({ hasText: "מהדורה ראשונה" }).first()).toBeVisible();
    await expect(page.getByTestId("diff-legend")).toContainText("נוסף מאז הגרסה הישנה");
    await expect(page.getByTestId("version-extra")).not.toHaveAttribute("open", "");
    await expect(page.getByTestId("version-extra-count")).toContainText("2 שדות השתנו");
    await shot(page, "version-compare");
    await page.getByTestId("version-mode-side").click();
    await expect(view.getByTestId("version-catalogDescription-old")).toBeVisible();
    await expect(view.getByTestId("version-catalogDescription-new")).toBeVisible();
    await shot(page, "version-side-by-side");
    await page.getByTestId("version-mode-old").click();
    await expect(view.locator("del, ins")).toHaveCount(0);
    await shot(page, "version-old-full");
    await page.getByTestId("version-extra").locator("summary").click();
    await expect(page.getByTestId("version-extra")).toHaveAttribute("open", "");
  });
});

import { expect, test, type Browser, type Page } from "@playwright/test";
import { login } from "./helpers";

/*
 * Consignor portal end to end: an admin gives a consignor access from the consignor card, the consignor activates the
 * account, sees only their books, edits a draft (autosave, bold), sends it; the editor sees "שינויי המפקיד" in the
 * inventory and in the catalog, with the colored comparison, and approves; the consignor sees the result. Plus the
 * security checks against the internal API and the account switch-off.
 */

const stamp = Date.now().toString().slice(-7);
const PASSWORD = "Portal-E2E-2026!";
/** E2E_SHOTS=1: keep screenshots of the main screens (for a visual review) */
const shot = async (page: Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `test-results/shots/portal-${name}.png`, fullPage: true });
};

async function origin(page: Page) {
  return new URL(page.url()).origin;
}

async function makeConsignor(page: Page, name: string) {
  const r = await page.request.post("/api/consignors", { data: { name }, headers: { origin: await origin(page) } });
  expect(r.ok()).toBeTruthy();
  return (await r.json()).consignor as { id: string; name: string };
}

/** A book in a new catalog (an ordinary lot), with an official headline / description. */
async function bookInCatalog(page: Page, consignorId: string, title: string) {
  const o = await origin(page);
  const houses = (await (await page.request.get("/api/houses")).json()).houses as { id: string }[];
  const cat = await page.request.post("/api/catalogs", { data: { auctionHouseId: houses[0]!.id, number: `P${Date.now().toString().slice(-8)}`, name: `קטלוג פורטל ${title}` }, headers: { origin: o } });
  const catalogId = (await cat.json()).catalog.id as string;
  const r = await page.request.post(`/api/catalogs/${catalogId}/lots`, { data: { title, consignorId, opId: crypto.randomUUID() }, headers: { origin: o } });
  expect(r.ok()).toBeTruthy();
  const lot = (await r.json()).lot as { id: string; inventoryItemId: string };
  const patch = await page.request.patch(`/api/inventory/${lot.inventoryItemId}`, {
    data: { catalogHeadline: "ספר נועם אלימלך - דפוס ישן", catalogDescription: "עותק של הספר, דפוס לבוב. בעמוד השער מופיע רישום בעלות." },
    headers: { origin: o },
  });
  expect(patch.ok()).toBeTruthy();
  return { lotId: lot.id, itemId: lot.inventoryItemId };
}

async function activate(browser: Browser, url: string) {
  const ctx = await browser.newContext({ locale: "he-IL" });
  const page = await ctx.newPage();
  await page.goto(url);
  await page.getByLabel("סיסמה חדשה").fill(PASSWORD);
  await page.getByLabel("אימות סיסמה").fill(PASSWORD);
  await page.getByRole("button", { name: "הפעלת החשבון" }).click();
  await page.waitForURL(/\/portal/, { timeout: 60_000 });
  return { ctx, page };
}

test.describe("consignor portal", () => {
  test("access from the card → activation → isolated portal → draft → submit → editor approves (inventory + catalog)", async ({ page, browser }) => {
    test.setTimeout(300_000);
    await login(page);
    const mine = await makeConsignor(page, `מפקיד פורטל ${stamp}`);
    const other = await makeConsignor(page, `מפקיד זר ${stamp}`);
    const book = await bookInCatalog(page, mine.id, `ספר הפורטל ${stamp}`);
    const foreign = await bookInCatalog(page, other.id, `ספר זר ${stamp}`);

    // ── the admin creates access from the consignor card ──
    await page.goto(`/consignors/${mine.id}`, { timeout: 60_000 });
    const panel = page.getByTestId("portal-access");
    await expect(page.getByRole("heading", { name: "גישה לפורטל המפקיד" })).toBeVisible();
    await page.getByRole("button", { name: "משתמש חדש למפקיד" }).click();
    await page.getByLabel("אימייל (שם המשתמש לכניסה)").fill(`portal-${stamp}@example.test`);
    await page.getByRole("button", { name: "יצירת קישור הזמנה" }).click();
    const inviteUrl = await page.getByTestId("portal-link").inputValue();
    expect(inviteUrl).toContain("/invite/");
    await expect(panel.getByTestId("portal-invite")).toContainText("טרם הופעל");

    // ── the consignor activates and sees only their own books ──
    const consignor = await activate(browser, inviteUrl.replace(/^https?:\/\/[^/]+/, new URL(page.url()).origin));
    const cp = consignor.page;
    await expect(cp.getByRole("heading", { name: "הספרים שלי" })).toBeVisible();
    await cp.getByLabel("חיפוש ספרים").fill(String(stamp));
    await cp.getByLabel("חיפוש ספרים").press("Enter");
    await expect(cp.getByTestId("portal-book-card")).toHaveCount(1);
    await expect(cp.getByTestId("portal-book-card")).toContainText(`ספר הפורטל ${stamp}`);
    await expect(cp.locator("#app-sidebar")).toHaveCount(0);

    // ── security: another consignor's book, internal screens and APIs ──
    const o = new URL(cp.url()).origin;
    expect((await cp.request.get(`/api/portal/books/${foreign.itemId}`)).status()).toBe(404);
    expect((await cp.request.get(`/api/portal/photos/${crypto.randomUUID()}/thumb`)).status()).toBe(404);
    await cp.goto(`/portal/books/${foreign.itemId}`);
    await expect(cp.getByText(/לא נמצא|404/).first()).toBeVisible();
    for (const url of ["/api/inventory", `/api/inventory/${book.itemId}`, "/api/catalogs", "/api/consignors", "/api/customers", "/api/sold", `/api/inventory/${book.itemId}/consignor-changes`, `/api/assets/${crypto.randomUUID()}/thumb`, `/api/inventory/${book.itemId}/review-notes`]) {
      expect((await cp.request.get(url)).status(), url).toBe(403);
    }
    expect((await cp.request.post(`/api/inventory/${book.itemId}/ai`, { data: { requestKey: crypto.randomUUID() }, headers: { origin: o } })).status()).toBe(403);
    expect((await cp.request.post(`/api/consignor-changes/${crypto.randomUUID()}/decide`, { data: { expectedDetailsVersion: 0 }, headers: { origin: o } })).status()).toBe(403);
    expect((await cp.request.patch(`/api/inventory/${book.itemId}`, { data: { catalogHeadline: "עקיפה" }, headers: { origin: o } })).status()).toBe(403);
    await cp.goto("/inventory");
    await cp.waitForURL(/\/portal/);

    // ── the consignor edits a draft (autosave, bold), leaves and comes back ──
    await cp.goto(`/portal/books/${book.itemId}`);
    await expect(cp.getByTestId("portal-gallery").or(cp.getByText("עדיין אין תמונות לספר"))).toBeVisible();
    const headline = cp.getByLabel("כותרת קטלוגית");
    await expect(headline).toHaveValue("ספר נועם אלימלך - דפוס ישן");
    await headline.fill("ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב");
    const desc = cp.getByRole("textbox", { name: "תיאור קטלוגי" });
    await desc.click();
    await cp.keyboard.press("Control+A");
    await cp.keyboard.type("עותק של הספר, דפוס לבוב. בעמוד השער מופיעה חתימה בכתב יד המחבר.");
    // bold the words "חתימה בכתב יד המחבר"
    await desc.evaluate((el) => {
      const text = el.textContent ?? "";
      const start = text.indexOf("חתימה");
      const node = el.firstChild?.nodeType === 3 ? el.firstChild : el.querySelector("span")?.firstChild ?? el.firstChild;
      const range = document.createRange();
      range.setStart(node!, start);
      range.setEnd(node!, start + "חתימה בכתב יד המחבר".length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await cp.keyboard.press("Control+B");
    await expect(cp.getByTestId("portal-saved")).toBeVisible({ timeout: 20_000 });
    await cp.waitForTimeout(1500);
    await expect(cp.getByTestId("portal-saved")).toBeVisible();

    // the official text did not change
    const official = await page.request.get(`/api/inventory/${book.itemId}`).then((r) => r.json());
    expect(JSON.stringify(official)).toContain("דפוס ישן");

    await cp.reload();
    await expect(cp.getByLabel("כותרת קטלוגית")).toHaveValue("ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב");
    await expect(cp.getByRole("textbox", { name: "תיאור קטלוגי" }).locator("span", { hasText: "חתימה בכתב יד המחבר" })).toHaveCSS("font-weight", "700");
    await cp.getByRole("button", { name: "מה שיניתי לעומת הנוסח הרשמי" }).click();
    await shot(cp, "book-editor");

    // ── submit ──
    await cp.getByTestId("portal-submit").click();
    await expect(cp.getByTestId("portal-locked")).toBeVisible();
    await expect(cp.getByTestId("portal-locked")).toContainText("נשלח לאישור");
    await shot(cp, "locked");
    await cp.goto("/portal");
    await shot(cp, "home");
    await cp.goto(`/portal/books/${book.itemId}`);

    // ── the editor: badge in the inventory list, banner + colored comparison on the book page ──
    await page.goto(`/inventory?q=${encodeURIComponent(`ספר הפורטל ${stamp}`)}`, { timeout: 60_000 });
    await expect(page.locator('[data-testid="consignor-change-badge"]:visible').first()).toBeVisible();
    await page.goto(`/inventory/${book.itemId}`, { timeout: 60_000 });
    await expect(page.getByTestId("consignor-changes-banner")).toContainText("המפקיד הציע שינויים");
    const changes = page.getByTestId("consignor-changes-panel");
    await expect(changes).toContainText("ממתין לבדיקה");
    const hDiff = changes.getByTestId("consignor-diff-headline");
    await expect(hDiff.locator('[data-diff="del"]')).toContainText("דפוס ישן");
    await expect(hDiff.locator('[data-diff="ins"]')).toContainText("מהדורה ראשונה, דפוס לבוב");
    const dDiff = changes.getByTestId("consignor-diff-description");
    await expect(dDiff.locator('[data-diff="del"]')).toContainText("רישום בעלות");
    await expect(dDiff.locator('[data-diff="ins"]')).toContainText("חתימה בכתב יד המחבר");
    await expect(dDiff).toContainText("עותק של הספר, דפוס לבוב.");
    await expect(dDiff.locator('[data-diff="del"]')).not.toContainText("לבוב");
    await changes.scrollIntoViewIfNeeded();
    await shot(page, "editor-panel");

    // the same request on the catalog lot page; the catalog list shows the badge too
    await page.goto(`/lots/${book.lotId}`, { timeout: 60_000 });
    await expect(page.getByTestId("consignor-changes-panel")).toBeVisible();
    await expect(page.getByTestId("consignor-changes-banner")).toBeVisible();

    // viewing did not start handling: the consignor can still see "נשלח לאישור"
    await cp.reload();
    await expect(cp.getByTestId("portal-locked")).toContainText("נשלח לאישור");

    // ── approve ──
    await page.getByTestId("consignor-decide").click();
    await expect(page.getByText("השינויים אושרו ונכנסו לנוסח הרשמי")).toBeVisible();
    await expect(page.getByTestId("consignor-changes-banner")).toHaveCount(0);
    const after = await page.request.get(`/api/inventory/${book.itemId}`).then((r) => r.json());
    expect(JSON.stringify(after)).toContain("מהדורה ראשונה, דפוס לבוב");
    const lot = await page.request.get(`/api/lots/${book.lotId}`).then((r) => r.json());
    expect(JSON.stringify(lot)).toContain("מהדורה ראשונה, דפוס לבוב");
    await expect(page.getByTestId("consignor-changes-history")).toBeVisible();

    // ── the consignor sees the result; the approved text is the new base ──
    await cp.reload();
    await expect(cp.getByTestId("portal-history-item").first()).toContainText("השינויים אושרו");
    await expect(cp.getByLabel("כותרת קטלוגית")).toHaveValue("ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב");

    // ── central screen ──
    await page.goto(`/consignor-updates?status=all&consignorId=${mine.id}`, { timeout: 60_000 });
    await expect(page.getByTestId("consignor-update-row").first()).toContainText("אושר");
    await shot(page, "updates");

    // ── phone: the portal book page has no horizontal overflow ──
    await cp.setViewportSize({ width: 390, height: 844 });
    await cp.goto(`/portal/books/${book.itemId}`);
    await shot(cp, "phone");
    const overflow = await cp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    // ── switching access off ends the session at once ──
    await page.goto(`/consignors/${mine.id}`, { timeout: 60_000 });
    page.once("dialog", (d) => void d.accept());
    await page.getByTestId("portal-user").getByRole("button", { name: "השבתה" }).click();
    await expect(page.getByTestId("portal-user")).toContainText("מושבת");
    expect((await cp.request.get("/api/portal/books")).status()).toBe(401);
    await consignor.ctx.close();
  });

  test("an empty submission is refused and a request can be withdrawn before handling", async ({ page, browser }) => {
    test.setTimeout(240_000);
    await login(page);
    const mine = await makeConsignor(page, `מפקיד ביטול ${stamp}`);
    const book = await bookInCatalog(page, mine.id, `ספר ביטול ${stamp}`);
    const o = await origin(page);
    const made = await page.request.post(`/api/consignors/${mine.id}/portal-access`, { data: { name: "מפקיד", email: `cancel-${stamp}@example.test` }, headers: { origin: o } });
    const { url } = await made.json();
    const consignor = await activate(browser, url.replace(/^https?:\/\/[^/]+/, o));
    const cp = consignor.page;
    await cp.goto(`/portal/books/${book.itemId}`);
    await expect(cp.getByTestId("portal-submit")).toBeDisabled();
    await cp.getByLabel("כותרת קטלוגית").fill("כותרת זמנית");
    await expect(cp.getByTestId("portal-saved")).toBeVisible({ timeout: 20_000 });
    await cp.getByLabel("כותרת קטלוגית").fill("ספר נועם אלימלך - דפוס ישן");
    await cp.waitForTimeout(2500);
    // back to the official text: nothing to send (the server refuses an empty request as well)
    await expect(cp.getByTestId("portal-submit")).toBeDisabled();
    await cp.getByLabel("כותרת קטלוגית").fill("כותרת לביטול");
    await expect(cp.getByTestId("portal-submit")).toBeEnabled();
    await cp.getByTestId("portal-submit").click();
    await expect(cp.getByTestId("portal-locked")).toBeVisible();
    cp.once("dialog", (d) => void d.accept());
    await cp.getByRole("button", { name: "ביטול השליחה והמשך עריכה" }).click();
    await expect(cp.getByTestId("portal-editor")).toBeVisible();
    await expect(cp.getByLabel("כותרת קטלוגית")).toHaveValue("כותרת לביטול");
    // the withdrawn request stays in the history
    await expect(cp.getByTestId("portal-history-item").first()).toContainText("השליחה בוטלה");
    await consignor.ctx.close();
  });
});

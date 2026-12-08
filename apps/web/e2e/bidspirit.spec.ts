import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { apiConsignor, login, uniqueNumber, uploadPhoto } from "./helpers";

/*
 * The manager's path through the screens, against the built-in simulator: readiness report, fix, first upload with live
 * progress, a change, and an update of that lot only.
 *
 * Needs the server on a LOCAL database, and E2E_DATABASE_URL pointing at the same one (the first AI analysis of the
 * books is recorded directly instead of calling a model).
 */

const dbUrl = process.env.E2E_DATABASE_URL;
const SHOTS = process.env.E2E_SHOTS_DIR;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

test.describe("bidspirit synchronization", () => {
  test.skip(!dbUrl, "needs E2E_DATABASE_URL (a local database)");
  test.setTimeout(600_000);

  test("readiness, upload, a change and a focused update", async ({ page }) => {
    const db = new PrismaClient({ datasourceUrl: dbUrl });
    await login(page);
    const origin = new URL(page.url()).origin;
    const headers = { origin };
    const post = async (url: string, data: object) => {
      const r = await page.request.post(url, { data, headers, timeout: 90_000 });
      expect(r.ok(), `${url}: ${await r.text()}`).toBeTruthy();
      return r.json();
    };

    const houses = await db.auctionHouse.findMany({ where: { slug: "avot", organization: { users: { some: { email: "admin@avot.local" } } } } });
    const house = houses[0]!;

    // a catalog with three lots: two ready, one not approved yet
    const number = uniqueNumber();
    const catalog = (await post("/api/catalogs", { auctionHouseId: house.id, number, name: `סנכרון ${number}` })).catalog;
    const consignor = await apiConsignor(page);
    const lots: { lotId: string; itemId: string }[] = [];
    for (let i = 1; i <= 3; i++) {
      const item = (await post("/api/inventory", { title: `ספר ביטספיריט ${i}`, consignorId: consignor.id, catalogHeadline: `ספר נדיר מספר ${i}`, catalogDescription: `תיאור קטלוגי של הספר ה-${i}.\nמהדורה ראשונה.`, opId: randomUUID() })).item;
      await uploadPhoto(page, item.id, { label: `${i}א`, w: 900, h: 1200 });
      await uploadPhoto(page, item.id, { label: `${i}ב`, category: "INTERIOR" });
      expect((await page.request.patch(`/api/inventory/${item.id}`, { data: { photoStatus: "COMPLETED" }, headers })).ok()).toBeTruthy();
      await db.inventoryItem.update({ where: { id: item.id }, data: { aiStatus: "COMPLETED", aiCompletedAt: new Date() } });
      const assigned = await post(`/api/inventory/${item.id}/assign`, { catalogId: catalog.id });
      const lotId = assigned.lot.id as string;
      expect((await page.request.patch(`/api/lots/${lotId}/price`, { data: { price: String(100 * i) }, headers })).ok()).toBeTruthy();
      lots.push({ lotId, itemId: item.id });
    }
    const approve = async (itemId: string) => {
      const item = await db.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
      await post(`/api/inventory/${itemId}/review`, { action: "approve", detailsVersion: item.detailsVersion });
    };
    await approve(lots[0]!.itemId);
    await approve(lots[1]!.itemId);

    // settings: the simulator
    await page.goto("/settings/integrations", { timeout: 120_000 });
    const card = page.getByTestId(`connection-${house.name}`);
    await card.getByLabel("מצב", { exact: true }).selectOption("MOCK");
    await card.getByRole("button", { name: "שמירה" }).click();
    await expect(card.getByRole("button", { name: "בדיקת חיבור" })).toBeVisible({ timeout: 60_000 });
    await card.getByRole("button", { name: "בדיקת חיבור" }).click();
    await expect(card).toContainText("החיבור תקין", { timeout: 60_000 });
    await card.getByText("הסימולטור: מה יש בו").click();
    page.on("dialog", (d) => void d.accept());
    await card.getByRole("button", { name: "איפוס הסימולטור" }).click();
    // every consignor is linked to a seller before anything of theirs can be sent
    await post(`/api/consignors/${consignor.id}/bidspirit`, { action: "link", houseId: house.id, sellerId: "900" });
    await shot(page, "01-settings");
    // the controlled trial screen, reading only
    await card.getByText("ניסוי חי מבוקר").click();
    await card.getByLabel("מזהה המכירה לניסוי").fill("227");
    await card.getByRole("button", { name: "שלב 1: קריאה בלבד" }).click();
    await expect(card.getByTestId("smoke-result")).toContainText("קריאת הקטלוג", { timeout: 60_000 });
    await expect(card.getByTestId("smoke-result")).toContainText("הרצה לקריאה בלבד");

    // from the catalog to the synchronization screen
    await page.goto(`/catalogs/${catalog.id}`, { timeout: 120_000 });
    await page.getByRole("button", { name: "סנכרון לביטספיריט" }).click();
    await expect(page.getByTestId("mock-banner")).toBeVisible({ timeout: 120_000 });
    await page.getByRole("button", { name: "הצגת המכירות בחשבון" }).click();
    await page.getByLabel("מכירה מהרשימה").selectOption("227");
    await page.getByRole("button", { name: "בדיקת המכירה" }).click();
    await expect(page.getByTestId("sale-inspection")).toContainText("0 פריטים כבר במכירה", { timeout: 60_000 });
    await page.getByRole("button", { name: "קישור הקטלוג למכירה הזו" }).click();
    await expect(page.getByTestId("linked-sale")).toContainText("227", { timeout: 60_000 });

    // the readiness report names the lot, the problem and where to fix it; the upload is blocked
    await page.getByRole("button", { name: "בדיקת מוכנות" }).click();
    await expect(page.getByTestId("readiness-summary")).toContainText("2 מתוך 3", { timeout: 60_000 });
    await expect(page.getByTestId("issues")).toContainText("פרטי הספר לא אושרו");
    await shot(page, "02-readiness");
    await page.getByRole("button", { name: "העלאת הקטלוג לביטספיריט" }).click();
    await expect(page.getByText("ההעלאה נחסמה")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("issues").getByRole("link", { name: "לתיקון" })).toHaveAttribute("href", `/lots/${lots[2]!.lotId}`);

    await approve(lots[2]!.itemId);
    await page.getByRole("button", { name: "בדיקת מוכנות" }).click();
    await expect(page.getByTestId("readiness-summary")).toContainText("3 מתוך 3", { timeout: 60_000 });

    // the first upload runs in the background
    await page.getByRole("button", { name: "העלאת הקטלוג לביטספיריט" }).click();
    await expect(page.getByTestId("last-run")).toContainText("הושלם ואומת", { timeout: 180_000 });
    await page.getByRole("tab", { name: /לוטים ושינויים/ }).click();
    for (const n of [1, 2, 3]) await expect(page.getByTestId(`lot-row-${n}`)).toContainText("מסונכרן");
    await shot(page, "03-uploaded");

    // change one price: the lot page says so, shows both values, and updates only this lot
    expect((await page.request.patch(`/api/lots/${lots[1]!.lotId}/price`, { data: { price: "275" }, headers })).ok()).toBeTruthy();
    await page.goto(`/lots/${lots[1]!.lotId}`, { timeout: 120_000 });
    const panel = page.getByTestId("bidspirit-lot");
    await expect(panel).toHaveAttribute("data-state", "CHANGED", { timeout: 60_000 });
    await expect(panel).toContainText("הפריט עודכן באבות, אך השינויים עדיין לא עודכנו בביטספיריט.");
    await expect(panel).toContainText("200");
    await expect(panel).toContainText("275");
    await shot(page, "04-lot-changed");

    await page.goto(`/catalogs/${catalog.id}`, { timeout: 120_000 });
    await expect(page.getByTestId("bidspirit-strip")).toContainText("2 מסונכרנים", { timeout: 60_000 });
    await shot(page, "05-catalog");

    await page.goto(`/lots/${lots[1]!.lotId}`);
    await panel.getByRole("button", { name: "עדכן עכשיו" }).click();
    await expect(panel).toHaveAttribute("data-state", "SYNCED", { timeout: 180_000 });
    const run = await db.syncRun.findFirstOrThrow({ where: { sale: { catalogId: catalog.id } }, orderBy: { createdAt: "desc" }, include: { items: true } });
    expect(run.items.map((i) => [i.lotNumber, i.action])).toEqual([[2, "UPDATE"]]);

    await page.goto(`/catalogs/${catalog.id}/bidspirit`);
    await page.getByRole("tab", { name: /היסטוריה/ }).click();
    await page.getByRole("button", { name: /עדכון לוט/ }).click();
    await expect(page.getByText("מחיר פתיחה השתנה")).toBeVisible({ timeout: 60_000 });
    await shot(page, "06-history");

    // a phone sees the same without sideways scrolling
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("tab", { name: /לוטים ושינויים/ }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await shot(page, "07-phone");
    await db.$disconnect();
  });
});

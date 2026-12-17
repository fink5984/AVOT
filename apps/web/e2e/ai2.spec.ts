import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { apiConsignor, login, uploadPhoto } from "./helpers";

/*
 * AI 2.0 end to end in a real browser, against the SCRIPTED fake provider (no paid call):
 *   node test/e2e-fake-openai.mjs      and the app on a TEST database with BOOK_AI_OPENAI_BASE_URL pointing at it
 *   E2E_FAKE_AI=1 E2E_BASE_URL=http://localhost:3200 npx playwright test e2e/ai2.spec.ts
 * Screenshots are written to docs/ai-2-screenshots.
 */
test.skip(!process.env.E2E_FAKE_AI, "needs the fake AI server and an app started against it: set E2E_FAKE_AI=1");

const SHOTS = path.resolve(process.cwd(), "../../docs/ai-2-screenshots");
const shot = (page: Page, name: string, locator?: string) => (locator ? page.locator(locator).first().screenshot({ path: path.join(SHOTS, `${name}.png`) }) : page.screenshot({ path: path.join(SHOTS, `${name}.png`) }));

test("one AI click prepares the catalog; edits, approval, final cover, lot price and monitoring", async ({ page }) => {
  test.setTimeout(300_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const headers = { origin };
  const consignor = await apiConsignor(page);
  const created = await page.request.post("/api/inventory", { data: { title: "חובות הלבבות", consignorId: consignor.id, opId: crypto.randomUUID() }, headers }).then((r) => r.json());
  const id = created.item.id as string;
  await uploadPhoto(page, id, { w: 900, h: 1300, label: "כריכה", category: "COVER" });
  await uploadPhoto(page, id, { w: 900, h: 1300, label: "שער", category: "TITLE_PAGE" });
  await uploadPhoto(page, id, { w: 900, h: 1300, label: "ב", category: "INTERIOR" });
  await uploadPhoto(page, id, { w: 900, h: 1300, label: "ג", category: "INTERIOR" });
  expect((await page.request.patch(`/api/inventory/${id}`, { data: { photoStatus: "COMPLETED" }, headers })).ok()).toBeTruthy();

  await page.goto(`/inventory/${id}`);
  const ai = page.locator("button[data-ai-status]");
  await ai.click();
  // the progress panel is shown only while it runs: against the fake model the run may end before it is seen
  await expect(ai).toHaveAttribute("data-ai-status", "COMPLETED", { timeout: 120_000 });

  await page.getByTestId("catalog-prep").click();
  const prep = page.getByRole("dialog");
  const tab = (name: RegExp | string) => prep.getByRole("tablist", { name: "הכנה לקטלוג" }).getByRole("tab", { name });
  await expect(prep).toContainText("מוכן", { timeout: 60_000 });
  await expect(prep.getByTestId("prep-categories")).toContainText("מוסר");
  await expect(prep.getByTestId("prep-categories")).toContainText("הקדשה");
  await expect(prep.getByTestId("prep-summary")).toContainText("הקדשה בכתב ידו של המחבר");
  await shot(page, "01-highlight-categories", "dialog[open]");

  await tab("הערכת שווי").click();
  const valuation = prep.getByTestId("valuation");
  await expect(valuation).toContainText("$600 - $900");
  await expect(valuation).toContainText("$500");
  await expect(valuation).toContainText("לא נמכר");
  await shot(page, "02-valuation", "dialog[open]");

  await prep.getByRole("button", { name: "סגירה" }).click();

  const media = page.getByTestId("book-media");
  const mediaTab = (name: string | RegExp) => media.getByRole("tablist", { name: "תמונות הספר" }).getByRole("tab", { name });
  await mediaTab(/תמונות לקטלוג/).click();
  const gallery = media.getByTestId("gallery-tab");
  await expect(gallery.locator("[data-testid=gallery-picture][data-selected=true]")).toHaveCount(5);
  await shot(page, "03-gallery", "[data-testid=book-media]");
  // remove one picture and save: the person's choice is kept
  await gallery.locator("[data-testid=gallery-picture]").nth(3).getByRole("button", { name: "הסרה מהגלריה" }).click();
  // saved at once, with nothing to approve; the other photos stay folded away until asked for
  await expect(gallery.locator("[data-testid=gallery-picture][data-selected=true]")).toHaveCount(4);
  await expect(gallery.getByTestId("gallery-rest")).toHaveCount(0);
  await gallery.getByRole("button", { name: /הוספת תמונות/ }).click();
  await expect(gallery.getByTestId("gallery-rest")).toBeVisible();
  await expect(gallery.getByRole("button", { name: /אישור|אימוץ|שמירת/ })).toHaveCount(0);

  await mediaTab(/תקריבים/).click();
  await expect(media.getByTestId("crop-card")).toHaveCount(2);
  await shot(page, "04-crops", "[data-testid=book-media]");
  await media.getByTestId("crop-card").first().getByRole("button", { name: "גבולות" }).click();
  const editor = page.getByTestId("crop-editor-area");
  await expect(editor.locator("img")).toHaveJSProperty("complete", true);
  const box = (await editor.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.6, { steps: 5 });
  await page.mouse.up();
  await shot(page, "05-crop-editor");
  await page.getByRole("dialog").getByRole("button", { name: "שמירה" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(media.getByTestId("crop-card").filter({ hasText: "נקבע ידנית" })).toHaveCount(1);

  // before the approval there is no cover and nothing to press
  await mediaTab("תמונת שער").click();
  const studio = media.getByTestId("design-studio");
  await expect(studio).toHaveAttribute("data-status", "WAITING_APPROVAL");
  await expect(studio).toContainText("אחרי אישור פרטי הספר");
  await expect(studio.getByRole("button")).toHaveCount(0);

  // approval (the existing review flow) triggers the finalizer and the final render in the background
  const item = await page.request.get(`/api/inventory/${id}`).then((r) => r.json());
  const approve = await page.request.post(`/api/inventory/${id}/review`, { data: { action: "approve", detailsVersion: item.item.detailsVersion }, headers });
  expect(approve.ok(), await approve.text()).toBeTruthy();
  await expect
    .poll(async () => {
      const p = await page.request.get(`/api/inventory/${id}/prep`).then((r) => r.json());
      return `${p.finalize?.status}/${p.design.design?.status}/${p.design.design?.fresh}`;
    }, { timeout: 90_000 })
    .toMatch(/(DONE|NEEDS_ATTENTION)\/READY\/true/);
  const final = await page.request.get(`/api/inventory/${id}/prep`).then((r) => r.json());
  const png = await page.request.get(final.design.design.finalUrl);
  expect(png.headers()["content-type"]).toBe("image/png");
  const buf = await png.body();
  expect(buf.readUInt32BE(16)).toBe(3000);
  expect(buf.readUInt32BE(20)).toBe(1800);
  await (await import("node:fs/promises")).writeFile(path.join(SHOTS, "07-final-cover.png"), buf);

  // the inventory shows the designed cover as the book's small picture, on a computer and on a phone
  const number = item.item.inventoryNumber as string;
  const size = page.viewportSize()!;
  for (const [name, viewport] of [["13-inventory-cover", size], ["14-inventory-cover-phone", { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(viewport);
    await page.goto(`/inventory?q=${number}`);
    const thumb = page.getByTestId("row-cover").filter({ visible: true }).first();
    await expect(thumb).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(320);
    await shot(page, name);
  }
  await page.setViewportSize(size);

  // the cover composed at the approval is on the book's screen, and can be edited now
  await page.goto(`/inventory/${id}`);
  await mediaTab("תמונת שער").click();
  const image = studio.getByTestId("design-image");
  await expect(image).toBeVisible({ timeout: 60_000 });
  await expect(image).toHaveJSProperty("complete", true);
  await shot(page, "06-design-studio", "[data-testid=book-media]");
  // what the screen loads is a light copy; the download stays the full image
  const light = await page.request.get((await image.getAttribute("src"))!);
  expect(light.headers()["content-type"]).toBe("image/webp");
  await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(1600);
  // the big words: looking at another one shows another picture at once (nothing saved); choosing it saves
  const leads = studio.getByTestId("design-leads");
  await expect(leads).toBeVisible({ timeout: 60_000 });
  const chips = leads.locator("button");
  expect(await chips.count()).toBeGreaterThanOrEqual(3);
  const shown = await image.getAttribute("src");
  await leads.getByTestId("design-lead-2").click();
  await expect(studio.getByTestId("design-trying")).toBeVisible({ timeout: 60_000 });
  await expect(image).not.toHaveAttribute("src", shown!);
  await expect(image).toHaveAttribute("src", /kind=try/);
  await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBeGreaterThan(0);
  await shot(page, "06b-looking-at-a-lead", "[data-testid=book-media]");
  await studio.getByTestId("design-trying").getByRole("button", { name: "ביטול" }).click();
  await expect(studio.getByTestId("design-trying")).toHaveCount(0);
  await leads.getByTestId("design-lead-3").click();
  await expect(studio.getByTestId("design-trying")).toBeVisible({ timeout: 60_000 });
  await studio.getByTestId("design-trying").getByRole("button", { name: "בחירה" }).click();
  await expect(studio.getByTestId("design-trying")).toHaveCount(0, { timeout: 30_000 });
  await expect(leads.getByTestId("design-lead-3")).toContainText("נבחר");
  const before = await image.getAttribute("src");
  // both ways of getting another design are on the toolbar, each said in words
  await expect(studio.getByRole("button", { name: "עיצוב מחדש עם AI" })).toBeVisible();
  await expect(studio.getByTestId("design-help")).toContainText("בלי עלות");
  await studio.getByRole("button", { name: "וריאציה חדשה" }).click();
  await expect(image).not.toHaveAttribute("src", before!, { timeout: 60_000 });

  // into a catalog: the lot shows the recommendation beside the (empty) starting price; a person adopts it
  const catalogs = await page.request.get("/api/catalogs").then((r) => r.json());
  let catalogId = (catalogs.catalogs as { id: string; status: string }[] | undefined)?.find((c) => c.status === "DRAFT")?.id;
  if (!catalogId) {
    const houses = await page.request.get("/api/houses").then((r) => r.json());
    const made = await page.request.post("/api/catalogs", { data: { auctionHouseId: houses.houses[0].id, number: `AI2-${Date.now() % 100000}`, name: "קטלוג בדיקה AI" }, headers });
    expect(made.ok(), await made.text()).toBeTruthy();
    catalogId = (await made.json()).catalog.id;
  }
  const assigned = await page.request.post(`/api/inventory/${id}/assign`, { data: { catalogId }, headers });
  expect(assigned.ok(), await assigned.text()).toBeTruthy();
  const lotId = (await assigned.json()).lot.id as string;
  await page.goto(`/lots/${lotId}`);
  const price = page.getByTestId("lot-valuation");
  await expect(price).toContainText("$500");
  await expect(page.getByTestId("lot-effective-gallery")).toHaveAttribute("data-source", "book");
  await shot(page, "08-lot-price-and-gallery");
  await price.getByRole("button", { name: /אימוץ ההמלצה/ }).click();
  await expect(page.getByTestId("lot-valuation").getByRole("button", { name: /אימוץ/ })).toHaveCount(0, { timeout: 30_000 });
  await page.getByTestId("book-media").getByRole("tab", { name: "תמונת שער" }).click();
  await expect(page.getByTestId("lot-design").getByTestId("design-image")).toBeVisible({ timeout: 90_000 });
  await shot(page, "09-lot-cover", "[data-testid=lot-design]");

  await page.goto("/settings/ai");
  await expect(page.getByTestId("pipeline-settings")).toBeVisible();
  await page.getByTestId("pipeline-settings").scrollIntoViewIfNeeded();
  await shot(page, "10-settings");
  await page.goto("/settings/ai-monitor");
  await expect(page.getByTestId("ai-monitor")).toContainText("compose");
  await shot(page, "11-monitor");
  await page.goto("/reports");
  await expect(page.getByTestId("category-report")).toContainText("מוסר");

  // phone width: the book page with its cover tab does not scroll sideways
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/inventory/${id}`);
  const small = page.getByTestId("book-media");
  await small.getByRole("tablist", { name: "תמונות הספר" }).getByRole("tab", { name: "תמונת שער" }).click();
  await expect(small.getByTestId("design-studio")).toBeVisible();
  await expect.poll(() => small.getByTestId("design-image").evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await shot(page, "12-mobile");
});

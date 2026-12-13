import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { login, markPhotoComplete } from "./helpers";

/*
 * The consignor finance flow as a manager does it: agreement, pictures, a bulk exception, a sale, the settlement,
 * a payment and the report. Run against a LOCAL database only (it creates data). Screenshots: e2e-shots/finance-*.png
 */

const shot = (name: string) => `test-results/finance/${name}.png`;

test("consignor commissions, settlement, payment and report", async ({ page }) => {
  test.setTimeout(300_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const post = async <T>(url: string, data: unknown, method: "post" | "put" = "post") => {
    const r = await page.request[method](url, { data, headers: { origin } });
    expect(r.ok(), `${url}: ${await r.text()}`).toBeTruthy();
    return (await r.json()) as T;
  };
  const stamp = Date.now() % 1_000_000;
  const consignor = (await post<{ consignor?: { id: string }; id?: string }>("/api/consignors", { name: `משפחת כהן ${stamp}`, phone: "050-1234567" }));
  const consignorId = (consignor.consignor?.id ?? consignor.id)!;

  // the agreement: 25% by default, with the worked example next to the field
  await page.goto(`/consignors/${consignorId}?tab=details`);
  await page.getByLabel("עמלת ברירת מחדל").check();
  await page.getByLabel("עמלת מוכר ברירת מחדל (%)").fill("25");
  await expect(page.getByTestId("rate-example")).toContainText("$75");
  await page.getByTestId("agreement-save").click();
  await page.getByTestId("agreement-confirm").click();
  await expect(page.getByText("יחול על פריטים חדשים").first()).toBeVisible();

  // a signed agreement
  await page.getByRole("button", { name: "העלאת מסמך" }).click();
  await page.getByLabel("כותרת המסמך").fill("הסכם הפקדה חתום");
  await page.locator('dialog input[type="file"]').setInputFiles({ name: "agreement.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%e2e") });
  await page.getByTestId("document-upload").click();
  await expect(page.getByTestId("documents")).toContainText("הסכם הפקדה חתום");
  await page.screenshot({ path: shot("02-agreement"), fullPage: true });

  const items: string[] = [];
  const titles = ["ספר הזוהר, מהדורה ראשונה", "משנה תורה לרמב״ם", "שולחן ערוך עם הגהות", "גביע כסף לקידוש", "הגדה של פסח מאוירת", "מחזור לימים נוראים"];
  for (const [i, title] of titles.entries()) {
    const r = await post<{ item: { id: string } }>("/api/inventory", { title, consignorId, itemType: i === 3 ? "JUDAICA" : "BOOK" });
    items.push(r.item.id);
    // the last one stays without a picture, to show the placeholder
    if (i < 5) await markPhotoComplete(page, r.item.id);
  }

  // the pictures, several chosen, one bulk exception
  await page.goto(`/consignors/${consignorId}`);
  await expect(page.getByTestId("item-card")).toHaveCount(6);
  await expect(page.getByTestId("item-card").nth(5)).toContainText("טרם צולם");
  await expect(page.getByTestId("item-card").first().getByTestId("commission")).toContainText("25%");
  await page.getByTestId("item-card").nth(1).getByRole("checkbox").check();
  await page.getByTestId("item-card").nth(2).getByRole("checkbox").check();
  await page.getByTestId("bulk-set").click();
  await page.getByLabel("עמלת מוכר (%)").fill("10");
  await expect(page.getByTestId("bulk-preview")).toContainText("ישתנו 2");
  await page.screenshot({ path: shot("04-bulk-dialog") });
  await page.getByTestId("bulk-confirm").click();
  await expect(page.getByTestId("item-card").nth(1).getByTestId("commission")).toContainText("10%");
  await page.getByTestId("item-card").nth(3).getByRole("checkbox").check();
  await page.screenshot({ path: shot("03-items-grid"), fullPage: true });
  await page.goto(`/consignors/${consignorId}?view=list`);
  await expect(page.getByTestId("item-row")).toHaveCount(6);
  await page.screenshot({ path: shot("05-items-list"), fullPage: true });

  // a sale of these books
  const houses = await page.request.get("/api/houses");
  const house = ((await houses.json()) as { houses?: { id: string; slug: string }[] }).houses?.find((h) => h.slug === "avot");
  expect(house, "the database needs the auction house \"avot\"").toBeTruthy();
  const created = await post<{ catalog?: { id: string }; id?: string }>("/api/catalogs", { number: `FIN-${stamp}`, name: "מכירת בדיקה", ...(house ? { auctionHouseId: house.id } : {}) });
  const catalogId = (created.catalog?.id ?? created.id)!;
  const lots: string[] = [];
  for (const id of items.slice(0, 5)) {
    const a = await post<{ lot?: { id: string }; id?: string }>(`/api/inventory/${id}/assign`, { catalogId });
    lots.push((a.lot?.id ?? a.id)!);
  }
  await page.goto(`/catalogs/${catalogId}`);
  await page.getByTestId("catalog-finance").click();
  await expect(page.getByTestId("finance-ready")).toBeVisible();
  await page.screenshot({ path: shot("06-catalog-readiness") });

  const prices = ["1000", "800", "500", "2000"];
  for (const [i, price] of prices.entries()) {
    const c = await post<{ customer?: { id: string }; id?: string }>("/api/customers", { name: `קונה ${stamp}-${i}`, email: `e2e-${stamp}-${i}@example.test` });
    await post("/api/sales", { lotId: lots[i], customerId: (c.customer?.id ?? c.id)!, hammerPrice: price });
  }
  await post(`/api/catalogs/${catalogId}/finish`, { markUnknownUnsold: true, reason: "לא נמכר" });

  // the settlement: draft, approval, payment
  await page.goto(`/consignors/${consignorId}?tab=settlements`);
  await expect(page.getByTestId("settlement-row")).toHaveCount(1);
  await page.getByTestId("settlement-row").click();
  await expect(page.getByTestId("settlement-line")).toHaveCount(4);
  page.on("dialog", (d) => void d.accept());
  await page.getByTestId("approve").click();
  await page.getByTestId("add-payment").click();
  await page.getByLabel("סכום (USD)").fill("1000");
  await page.getByLabel("מספר אסמכתה").fill("REF-77");
  await page.getByTestId("payment-save").click();
  await expect(page.getByTestId("payments")).toContainText("REF-77");
  await page.screenshot({ path: shot("08-settlement-detail") });

  const href = (await page.getByTestId("report-pdf").getAttribute("href"))!;
  const pdf = await page.request.get(href);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  writeFileSync("test-results/finance/report.pdf", await pdf.body());
  const preview = await page.context().newPage();
  await preview.setViewportSize({ width: 900, height: 1200 });
  await preview.goto(href.replace("download=1", "format=html"));
  await preview.screenshot({ path: shot("09-report"), fullPage: true });
  await preview.close();

  await page.goto(`/consignors?q=${stamp}`);
  await expect(page.getByTestId("consignor-metrics")).toBeVisible();
  await page.screenshot({ path: shot("01-consignors"), fullPage: true });
  await page.goto(`/consignors?tab=settlements`);
  await expect(page.getByTestId("settlement-totals").first()).toBeVisible();
  await page.screenshot({ path: shot("07-settlements-tab"), fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/consignors/${consignorId}`);
  await expect(page.getByTestId("item-card")).toHaveCount(6);
  await expect(page.getByTestId("item-card").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: shot("10-mobile-items") });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

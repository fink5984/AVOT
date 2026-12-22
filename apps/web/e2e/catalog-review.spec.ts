import { expect, test } from "@playwright/test";
import { apiConsignor, login, addLotViaInventory, markPhotoComplete } from "./helpers";

/** The lots of a catalog show the review state of each book (from the inventory), can be filtered and sorted by it, and become cards on a phone. */
test.describe("catalog lots: review state", () => {
  async function setup(page: import("@playwright/test").Page) {
    await login(page);
    const origin = new URL(page.url()).origin;
    const consignor = await apiConsignor(page, "מפקיד E2E-קטלוג-בדיקה");
    // through the API (the dialog of a long catalogs list is slow to open on a dev server)
    const houses = (await (await page.request.get("/api/houses")).json()).houses as { id: string }[];
    const made = await page.request.post("/api/catalogs", { data: { auctionHouseId: houses[0]!.id, number: `R${Date.now().toString().slice(-8)}`, name: `קטלוג בדיקה E2E ${Date.now()}` }, headers: { origin } });
    const catalogId = (await made.json()).catalog.id as string;
    const mk = async (title: string) => {
      const r = await addLotViaInventory(page, catalogId, { title, author: "מחבר", consignorId: consignor.id, opId: crypto.randomUUID() });
      expect(r.ok()).toBeTruthy();
      return (await r.json()).lot as { id: string; inventoryItemId: string };
    };
    const a = await mk("ספר ממתין לבדיקה");
    const b = await mk("ספר בבדיקה");
    const c = await mk("ספר מאושר");
    const post = (id: string, data: unknown) => page.request.post(`/api/inventory/${id}/review`, { data, headers: { origin } });
    await post(b.inventoryItemId, { action: "start" });
    await post(c.inventoryItemId, { action: "start" });
    await markPhotoComplete(page, c.inventoryItemId); // a book is approved only after its photography is complete
    const v = (await (await page.request.get(`/api/inventory/${c.inventoryItemId}`)).json()).item.detailsVersion as number;
    expect((await post(c.inventoryItemId, { action: "approve", detailsVersion: v })).ok()).toBeTruthy();
    return { catalogId, a, b, c };
  }

  test("status, who approved, filter and sort by review state", async ({ page }) => {
    const { catalogId } = await setup(page);
    await page.goto(`/catalogs/${catalogId}`);
    const table = page.locator("table");
    await expect(table.getByText("מאושר", { exact: true })).toBeVisible();
    await expect(table.getByText("בבדיקה", { exact: true })).toBeVisible();
    await expect(table.getByText(/מאושר - /)).toBeVisible();

    // the extended filter window, the same as the inventory's
    await page.getByTestId("list-filter-button").click();
    const dlg = page.getByRole("dialog", { name: "סינון" });
    await dlg.getByRole("button", { name: "מאושר", exact: true }).click();
    await dlg.getByTestId("filter-apply").click();
    await expect(table.getByRole("link", { name: "ספר מאושר" })).toBeVisible();
    await expect(table.getByRole("link", { name: "ספר בבדיקה" })).toHaveCount(0);
    await expect(page.getByTestId("active-filters")).toContainText("סקירת פרטים: מאושר");
    await page.getByTestId("list-reset").click();
    await expect(table.getByRole("link", { name: "ספר בבדיקה" })).toBeVisible();
    await expect(page.getByTestId("active-filters")).toHaveCount(0);

    await page.getByLabel("מיון").selectOption("review");
    const first = await table.locator("tbody tr").first().innerText();
    expect(first).toContain("ספר בבדיקה"); // nothing waits for review here: in-review books come before approved ones
    const last = await table.locator("tbody tr").last().innerText();
    expect(last).toContain("ספר מאושר");
  });

  for (const width of [320, 390]) {
    test(`phone cards at ${width}px: no sideways scroll, actions reachable`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      const { catalogId } = await setup(page);
      await page.goto(`/catalogs/${catalogId}`);
      await expect(page.locator("table")).toBeHidden();
      const card = page.locator("ul li", { hasText: "ספר מאושר" }).first();
      await expect(card.getByText("מאושר", { exact: true })).toBeVisible();
      await expect(card.getByRole("button", { name: /פעולות לפריט/ })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      await page.getByRole("button", { name: "סינון ומיון" }).click();
      await expect(page.getByTestId("list-filter-button")).toBeVisible();
    });
  }
});

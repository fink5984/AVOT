import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { login } from "./helpers";

/* Deleting a book moves it to the recycle bin: gone from the inventory, restorable whole from the bin screen. */
test("a deleted book waits in the recycle bin and can be restored", async ({ page }) => {
  test.setTimeout(240_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const run = Date.now().toString().slice(-6);
  const title = `ספר לסל ${run}`;
  const consignor = (await (await page.request.post("/api/consignors", { data: { name: `מפקיד סל ${run}` }, headers: { origin } })).json()).consignor as { id: string };
  const r = await page.request.post("/api/inventory", { data: { title, consignorId: consignor.id, opId: randomUUID() }, headers: { origin } });
  expect(r.ok(), await r.text()).toBeTruthy();
  const book = (await r.json()).item as { id: string; inventoryNumber: string };

  await page.goto(`/inventory?q=${encodeURIComponent(title)}`, { timeout: 120_000 });
  await page.locator("tbody").getByLabel(`בחירת ${book.inventoryNumber}`).check();
  await page.getByRole("button", { name: "מחיקה", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /לסל המחזור/ });
  await expect(dialog).toContainText("אפשר להחזיר אותם תוך 14 ימים");
  if (process.env.E2E_SHOTS_DIR) await dialog.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/bin-dialog.png` });
  await dialog.getByTestId("delete-confirm").click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect(page.locator("tbody").getByLabel(`בחירת ${book.inventoryNumber}`)).toHaveCount(0);

  // in the bin, with the days that are left
  await page.goto("/inventory");
  await page.getByTestId("bin-link").click();
  const row = page.getByTestId("bin-row").filter({ has: page.getByText(book.inventoryNumber) });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText("14 ימים");
  if (process.env.E2E_SHOTS_DIR) await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/bin-page.png` });

  await row.getByLabel(`בחירת ${book.inventoryNumber}`).check();
  await page.getByTestId("bin-restore").click();
  await expect(row).toHaveCount(0, { timeout: 30_000 });
  const back = await page.request.get(`/api/inventory/${book.id}`).then((x) => x.json());
  expect(back.item.title).toBe(title);
  await page.goto(`/inventory?q=${encodeURIComponent(title)}`);
  await expect(page.locator("tbody").getByLabel(`בחירת ${book.inventoryNumber}`)).toHaveCount(1);
});

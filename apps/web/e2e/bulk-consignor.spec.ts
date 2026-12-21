import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { login, pickConsignor } from "./helpers";

/* Several books chosen at once, given to one consignor: the dialog says who owns what before anything changes. */
test("choose books, give them to a consignor, with the present owners shown first", async ({ page }) => {
  test.setTimeout(240_000);
  await login(page);
  const origin = new URL(page.url()).origin;
  const run = Date.now().toString().slice(-6);
  const mk = async (name: string) => (await (await page.request.post("/api/consignors", { data: { name }, headers: { origin } })).json()).consignor as { id: string; name: string };
  const target = await mk(`יעד ${run}`);
  const levi = await mk(`לוי ${run}`);
  const cohen = await mk(`כהן ${run}`);
  const books: { id: string; inventoryNumber: string }[] = [];
  for (const [i, owner] of [target, levi, levi, cohen].entries()) {
    const r = await page.request.post("/api/inventory", { data: { title: `ספר שיוך ${run} ${i + 1}`, consignorId: owner.id, opId: randomUUID() }, headers: { origin } });
    expect(r.ok(), await r.text()).toBeTruthy();
    books.push((await r.json()).item);
  }

  await page.goto(`/inventory?q=${encodeURIComponent(`שיוך ${run}`)}`, { timeout: 120_000 });
  for (const b of books) await page.locator("tbody").getByLabel(`בחירת ${b.inventoryNumber}`).check();
  await page.getByTestId("bulk-consignor").click();
  const dialog = page.getByRole("dialog", { name: "שיוך למפקיד" });
  // the list of consignors opens in full inside the short dialog: nothing to scroll to reach it
  await dialog.getByRole("combobox").click();
  const list = dialog.getByRole("listbox");
  await expect(list).toBeVisible();
  const scroller = dialog.locator("div.overflow-y-auto").first();
  await expect.poll(() => scroller.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
  const [listBox, scrollBox] = [await list.boundingBox(), await scroller.boundingBox()];
  expect(listBox!.y + listBox!.height).toBeLessThanOrEqual(scrollBox!.y + scrollBox!.height + 1);
  await page.keyboard.press("Escape");
  await pickConsignor(dialog, target.name);

  // before the confirmation: one is already the target's, the others are listed by their present owner
  const others = dialog.getByTestId("bulk-consignor-others");
  await expect(others).toBeVisible({ timeout: 30_000 });
  await expect(others).toContainText(`3 ספרים כבר משויכים למפקידים אחרים`);
  await expect(others).toContainText(`שייכים כעת ל${levi.name}: 2`);
  await expect(others).toContainText(`שייכים כעת ל${cohen.name}: 1`);
  await expect(others).toContainText(books[1]!.inventoryNumber);
  await expect(dialog).toContainText("1 מהספרים כבר שייכים");
  await expect(dialog.getByTestId("bulk-consignor-confirm")).toContainText("אישור: להעביר 3 ספרים");
  if (process.env.E2E_SHOTS_DIR) await dialog.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/bulk-consignor.png` });
  // nothing changed by looking
  const before = await page.request.get(`/api/inventory/${books[1]!.id}`).then((r) => r.json());
  expect(before.item.consignorId).toBe(levi.id);

  await dialog.getByTestId("bulk-consignor-confirm").click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  for (const b of books) expect((await page.request.get(`/api/inventory/${b.id}`).then((r) => r.json())).item.consignorId).toBe(target.id);
});

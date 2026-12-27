import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { apiConsignor, login, uniqueNumber, uploadPhoto } from "./helpers";

/*
 * Several chosen lots moved together: with the button in the selection bar (a place typed in), and by dragging one of the
 * chosen rows (all of them go). Needs the server on a LOCAL database and E2E_DATABASE_URL pointing at it.
 */
const dbUrl = process.env.E2E_DATABASE_URL;
const SHOTS = process.env.E2E_SHOTS_DIR;

test.describe("move chosen lots together", () => {
  test.skip(!dbUrl, "needs E2E_DATABASE_URL (a local database)");
  test.setTimeout(600_000);

  test("the button with a typed place, then a drag of one chosen row", async ({ page }) => {
    const db = new PrismaClient({ datasourceUrl: dbUrl });
    await login(page);
    const origin = new URL(page.url()).origin;
    const headers = { origin };
    const post = async (url: string, data: object) => {
      const r = await page.request.post(url, { data, headers, timeout: 90_000 });
      expect(r.ok(), `${url}: ${await r.text()}`).toBeTruthy();
      return r.json();
    };
    const house = (await db.auctionHouse.findMany({ where: { slug: "avot", organization: { users: { some: { email: "admin@avot.local" } } } } }))[0]!;
    const number = uniqueNumber();
    const catalog = (await post("/api/catalogs", { auctionHouseId: house.id, number, name: `גוש ${number}` })).catalog;
    const consignor = await apiConsignor(page);
    const N = 10;
    for (let i = 1; i <= N; i++) {
      const item = (await post("/api/inventory", { title: `ספר גוש ${i}`, consignorId: consignor.id, opId: randomUUID() })).item;
      await uploadPhoto(page, item.id, { label: `${i}`, w: 600, h: 800 });
      expect((await page.request.patch(`/api/inventory/${item.id}`, { data: { photoStatus: "COMPLETED" }, headers })).ok()).toBeTruthy();
      await post(`/api/inventory/${item.id}/assign`, { catalogId: catalog.id });
    }
    const order = async () => (await db.lot.findMany({ where: { catalogId: catalog.id }, orderBy: { lotNumber: "asc" }, select: { title: true } })).map((l) => l.title.replace("ספר גוש ", "")).join(" ");
    expect(await order()).toBe("1 2 3 4 5 6 7 8 9 10");

    await page.goto(`/catalogs/${catalog.id}`, { timeout: 120_000 });
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(N, { timeout: 60_000 });
    const pick = async (n: number) => rows.nth(n - 1).getByRole("checkbox").check();

    // 1. the button: lots 8, 9 and 3 go to place 2
    await pick(8);
    await pick(9);
    await pick(3);
    await page.getByTestId("bulk-move-place").click();
    await page.getByTestId("move-place-input").fill("2");
    await expect(page.getByTestId("move-place-preview")).toContainText("2");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/block-dialog.png` });
    await page.getByRole("button", { name: "העברה", exact: true }).click();
    await expect.poll(order, { timeout: 30_000 }).toBe("1 3 8 9 2 4 5 6 7 10");
    await page.reload();
    await expect(rows).toHaveCount(N);
    await expect(rows.nth(2).locator("td").nth(2)).toBeVisible();

    // 2. the drag: the chosen lots (titles 3, 8, 9 are rows 2-4 now) go together, by dragging the middle one to the end
    await pick(2);
    await pick(3);
    await pick(4);
    const grip = rows.nth(2).getByRole("button", { name: /גרירת פריט/ });
    const box = (await grip.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 30, { steps: 5 });
    await expect(page.getByTestId("drag-group-chip")).toContainText("3");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/block-drag.png` });
    const last = (await rows.last().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, last.y + last.height - 6, { steps: 10 });
    await page.mouse.up();
    await expect.poll(order, { timeout: 30_000 }).toBe("1 2 4 5 6 7 10 3 8 9");
    await page.reload();
    await expect(rows).toHaveCount(N);
    await db.$disconnect();
  });
});

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { apiConsignor, login, uniqueNumber, uploadPhoto } from "./helpers";

/*
 * Dragging a lot to another place in the catalog, with the mouse and the keyboard: the grip on the row, the page that
 * scrolls by itself near the edge, the numbers that change at once and stay after a reload.
 * Needs the server on a LOCAL database and E2E_DATABASE_URL pointing at it.
 */
const dbUrl = process.env.E2E_DATABASE_URL;
const SHOTS = process.env.E2E_SHOTS_DIR;

test.describe("drag a lot in the catalog", () => {
  test.skip(!dbUrl, "needs E2E_DATABASE_URL (a local database)");
  test.setTimeout(600_000);

  test("first lot to the end of a long list, then a short move, then the keyboard", async ({ page }) => {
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
    const catalog = (await post("/api/catalogs", { auctionHouseId: house.id, number, name: `גרירה ${number}` })).catalog;
    const consignor = await apiConsignor(page);
    const N = 24;
    for (let i = 1; i <= N; i++) {
      const item = (await post("/api/inventory", { title: `ספר גרירה ${i}`, consignorId: consignor.id, opId: randomUUID() })).item;
      await uploadPhoto(page, item.id, { label: `${i}`, w: 600, h: 800 });
      expect((await page.request.patch(`/api/inventory/${item.id}`, { data: { photoStatus: "COMPLETED" }, headers })).ok()).toBeTruthy();
      await post(`/api/inventory/${item.id}/assign`, { catalogId: catalog.id });
    }
    const order = async () => (await db.lot.findMany({ where: { catalogId: catalog.id }, orderBy: { lotNumber: "asc" }, select: { title: true, lotNumber: true } })).map((l) => `${l.lotNumber}:${l.title.replace("ספר גרירה ", "")}`);
    expect((await order())[0]).toBe("1:1");

    await page.goto(`/catalogs/${catalog.id}`, { timeout: 120_000 });
    const grips = page.getByRole("button", { name: /גרירת פריט/ });
    await expect(grips.first()).toBeVisible({ timeout: 60_000 });
    // the table (desktop) is the one that is shown here
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(N);

    // 1. the first lot, with the mouse, to the very end: the page has to scroll by itself
    const first = rows.first().getByRole("button", { name: /גרירת פריט/ });
    const box = (await first.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 40, { steps: 5 });
    const vh = page.viewportSize()!.height;
    // hold near the bottom edge: the page scrolls by itself until the last row is in view
    await page.mouse.move(box.x + box.width / 2, vh - 8, { steps: 10 });
    for (let i = 0; i < 80; i++) {
      await page.waitForTimeout(100);
      const last = await rows.last().boundingBox();
      if (last && last.y + last.height < vh) break;
    }
    // the app scrolls inside its own container, not the window
    const scrolled = await rows.first().evaluate((el) => {
      let n: HTMLElement | null = el as HTMLElement;
      while (n && n.scrollHeight <= n.clientHeight + 1) n = n.parentElement;
      return n ? n.scrollTop : 0;
    });
    expect(scrolled, "the page scrolled by itself").toBeGreaterThan(200);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/drag-during.png` });
    const last = (await rows.last().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, last.y + last.height - 6, { steps: 8 });
    await page.mouse.up();

    // the numbers change on screen at once
    await expect(rows.last().locator("td").nth(1)).toContainText(String(N));
    await expect.poll(async () => (await order()).at(-1), { timeout: 30_000 }).toBe(`${N}:1`);
    expect((await order()).slice(0, 3)).toEqual(["1:2", "2:3", "3:4"]);
    await page.reload();
    await expect(rows).toHaveCount(N);
    await expect(rows.first()).toContainText("ספר גרירה 2");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/drag-after.png` });

    // 2. a short move: the third row one place up
    await rows.first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const third = rows.nth(2).getByRole("button", { name: /גרירת פריט/ });
    const b3 = (await third.boundingBox())!;
    const b2 = (await rows.nth(1).boundingBox())!;
    await page.mouse.move(b3.x + b3.width / 2, b3.y + b3.height / 2);
    await page.mouse.down();
    await page.mouse.move(b3.x + b3.width / 2, b3.y + 10, { steps: 4 });
    await page.mouse.move(b3.x + b3.width / 2, b2.y + 5, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await order()).slice(0, 3), { timeout: 30_000 }).toEqual(["1:2", "2:4", "3:3"]);

    // 3. the keyboard: the grip, space, an arrow, space
    await rows.nth(0).getByRole("button", { name: /גרירת פריט/ }).focus();
    await page.keyboard.press("Space");
    await page.waitForTimeout(300);
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(300);
    await page.keyboard.press("Space");
    await expect.poll(async () => (await order()).slice(0, 3), { timeout: 30_000 }).toEqual(["1:4", "2:2", "3:3"]);

    // with a filter on, the grips are gone and the page says why
    await page.getByLabel("סינון פריטים").fill("גרירה 5");
    await expect(page.getByRole("button", { name: /גרירת פריט/ })).toHaveCount(0);
    await expect(page.getByText("לשינוי הסדר בגרירה").first()).toBeAttached();
    await db.$disconnect();
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    test("a finger on the grip drags a card; the page scrolls by itself near the edge", async ({ page }) => {
      const db = new PrismaClient({ datasourceUrl: dbUrl });
      await login(page);
      const catalog = (await db.catalog.findMany({ where: { name: { startsWith: "גרירה " } }, orderBy: { createdAt: "desc" }, take: 1 }))[0]!;
      const order = async () => (await db.lot.findMany({ where: { catalogId: catalog.id }, orderBy: { lotNumber: "asc" }, select: { title: true, lotNumber: true } })).map((l) => `${l.lotNumber}:${l.title.replace("ספר גרירה ", "")}`);
      const before = await order();
      await page.goto(`/catalogs/${catalog.id}`, { timeout: 120_000 });
      const cards = page.locator("main li").filter({ has: page.getByRole("button", { name: /גרירת פריט/ }) });
      await expect(cards.first()).toBeVisible({ timeout: 60_000 });
      const grip = cards.first().getByRole("button", { name: /גרירת פריט/ });
      const b = (await grip.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      const x = b.x + b.width / 2;
      await touch("touchStart", x, b.y + b.height / 2);
      for (let i = 1; i <= 6; i++) await touch("touchMove", x, b.y + b.height / 2 + i * 6);
      await touch("touchMove", x, 836);
      await page.waitForTimeout(2500);
      // released where the page scrolled to: the card went a long way down, and every number is still used once
      await touch("touchEnd", x, 836);
      const moved = before[0]!.split(":")[1]!;
      await expect.poll(async () => Number((await order()).find((v) => v.endsWith(`:${moved}`))!.split(":")[0]), { timeout: 30_000 }).toBeGreaterThan(12);
      const after = await order();
      expect(after.map((v) => Number(v.split(":")[0]))).toEqual(before.map((v) => Number(v.split(":")[0])));
      expect(new Set(after).size).toBe(after.length);
      await db.$disconnect();
    });
  });
});

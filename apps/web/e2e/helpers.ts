import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { expect, type Locator, type Page } from "@playwright/test";

export const ADMIN = {
  email: process.env.E2E_ADMIN_EMAIL ?? "admin@avot.local",
  password: process.env.E2E_ADMIN_PASSWORD ?? "Avot-Dev-2026!",
};

export async function login(page: Page, creds = ADMIN) {
  await page.goto("/login");
  await page.getByLabel("אימייל").fill(creds.email);
  await page.getByLabel("סיסמה").fill(creds.password);
  await page.getByRole("button", { name: "כניסה" }).click();
  // the global search is visible at every width (the side navigation is a drawer on phones)
  await expect(page.getByRole("searchbox", { name: "חיפוש גלובלי" })).toBeVisible();
}

/** Capture preferences persist per user — tests start from the defaults. */
export async function resetCapturePrefs(page: Page) {
  const origin = new URL(page.url()).origin;
  await page.request.put("/api/preferences/capture", {
    data: { value: { filmstripScope: "category", continuous: false, lastCamera: null, agentUrl: "http://127.0.0.1:47800", sound: true, captureKey: null } },
    headers: { origin },
  });
  await page.evaluate(() => localStorage.removeItem("avot.capturePrefs"));
}

/**
 * Uploads a REAL photo to a book through the capture protocol (register, then the bytes), and waits until its main file is
 * verified: what "a valid photo" means to the photography rule. The picture is drawn here (a page-like card with a number),
 * `w` x `h` pixels, so a tall page and a wide spread can be told apart in the screenshots.
 */
export async function uploadPhoto(page: Page, itemId: string, opts: { w?: number; h?: number; label?: string; category?: "COVER" | "TITLE_PAGE" | "INTERIOR" | "EXTERIOR" } = {}) {
  const origin = new URL(page.url()).origin;
  const w = opts.w ?? 1200;
  const h = opts.h ?? 900;
  const label = opts.label ?? "1";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#e9dcc3"/><rect x="${w * 0.06}" y="${h * 0.06}" width="${w * 0.88}" height="${h * 0.88}" fill="none" stroke="#5b3a1e" stroke-width="${Math.max(4, w / 120)}"/><text x="50%" y="50%" font-size="${Math.min(w, h) / 3}" text-anchor="middle" dominant-baseline="middle" font-family="serif" fill="#5b3a1e">${label}</text></svg>`;
  const bytes = await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const reg = await page.request.post("/api/captures", {
    data: { captureId: randomUUID(), inventoryItemId: itemId, category: opts.category ?? "COVER", source: "WEBCAM", capturedAt: new Date().toISOString(), files: [{ role: "PRIMARY", originalFilename: `e2e-${label}.jpg`, mimeType: "image/jpeg", sizeBytes: bytes.length, sha256, width: w, height: h }] },
    headers: { origin },
  });
  expect(reg.ok(), await reg.text()).toBeTruthy();
  const body = (await reg.json()) as { assetId: string; files: { uploadUrl: string }[] };
  const put = await page.request.put(body.files[0]!.uploadUrl, { data: bytes, headers: { origin, "content-type": "image/jpeg" } });
  expect(put.ok(), await put.text()).toBeTruthy();
  // the picture is processed by a background job; until then the book can be neither assigned, merged nor approved
  // (its thumbnail exists once it was)
  await expect.poll(async () => (await page.request.get(`/api/assets/${body.assetId}/thumb`)).status(), { timeout: 60_000 }).toBe(200);
  return body.assetId;
}

/**
 * Photography is complete the way the system now checks it: a real verified photo, and the status COMPLETED. (The status
 * alone is not enough any more; the AI analysis and the final approval need both.)
 */
export async function markPhotoComplete(page: Page, itemId: string) {
  const origin = new URL(page.url()).origin;
  await uploadPhoto(page, itemId);
  const r = await page.request.patch(`/api/inventory/${itemId}`, { data: { photoStatus: "COMPLETED" }, headers: { origin } });
  expect(r.ok()).toBeTruthy();
}

export const uniqueNumber = () => `E${Date.now().toString().slice(-7)}`;

/** Creates a catalog through the UI and lands on its lots page. */
export async function createCatalog(page: Page, name: string) {
  const number = uniqueNumber();
  await page.goto("/catalogs");
  await page.getByRole("button", { name: "קטלוג חדש" }).click();
  const dialog = page.getByRole("dialog", { name: "קטלוג חדש" });
  await dialog.getByLabel("מספר").fill(number);
  await dialog.getByLabel("שם הקטלוג").fill(name);
  await page.getByRole("button", { name: "יצירת קטלוג" }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  return { number, catalogId: page.url().split("/catalogs/")[1]!.split(/[?#]/)[0]! };
}

export const E2E_CONSIGNOR = "מפקיד E2E";

/** A consignor for tests that create books through the API (every new book needs one). Reused by name. */
export async function apiConsignor(page: Page, name = E2E_CONSIGNOR): Promise<{ id: string; name: string }> {
  const origin = new URL(page.url()).origin;
  const found = await page.request.get(`/api/consignors?q=${encodeURIComponent(name)}`).then((r) => r.json());
  const hit = (found.consignors as { id: string; name: string }[]).find((c) => c.name === name);
  if (hit) return hit;
  const made = await page.request.post("/api/consignors", { data: { name }, headers: { origin } }).then((r) => r.json());
  return made.consignor;
}

/** Chooses a consignor in the picker inside a dialog (type to search, click the row). */
export async function pickConsignor(dialog: Locator, name = E2E_CONSIGNOR) {
  const combo = dialog.getByRole("combobox");
  if ((await combo.inputValue()) === name) return; // the last consignor is already offered
  await combo.click();
  await combo.fill(name);
  await dialog.getByRole("option", { name: new RegExp(`^${name}`) }).first().click();
  await expect(combo).toHaveValue(name);
}

/**
 * A book in a catalog, the only way there is now (creating a book straight inside a catalog is closed): received in the
 * inventory, given a real photo, marked complete, assigned - and then put back to "not photographed" (the photo goes to the
 * recycle bin), because the specs that use it go on to photograph the book themselves. Returns the assignment response
 * ({ lot }), like the old POST /api/catalogs/:id/lots.
 */
export async function addLotViaInventory(page: Page, catalogId: string, data: { title: string; consignorId: string; author?: string; subtitle?: string; printYear?: string; printPlace?: string; shortDescription?: string; description?: string; internalNotes?: string; opId?: string; textFormat?: unknown }) {
  const origin = new URL(page.url()).origin;
  const made = await page.request.post("/api/inventory", { data: { title: data.title, consignorId: data.consignorId, author: data.author, subtitle: data.subtitle, printYear: data.printYear, printPlace: data.printPlace, internalNotes: data.internalNotes, opId: data.opId ?? randomUUID() }, headers: { origin } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const itemId = (await made.json()).item.id as string;
  const assetId = await uploadPhoto(page, itemId);
  expect((await page.request.patch(`/api/inventory/${itemId}`, { data: { photoStatus: "COMPLETED" }, headers: { origin } })).ok()).toBeTruthy();
  const r = await page.request.post(`/api/inventory/${itemId}/assign`, { data: { catalogId, title: data.title, shortDescription: data.shortDescription, description: data.description, textFormat: data.textFormat }, headers: { origin } });
  if (r.ok()) {
    await page.request.post("/api/assets/delete", { data: { assetIds: [assetId] }, headers: { origin } });
    await page.request.patch(`/api/inventory/${itemId}`, { data: { photoStatus: "NOT_STARTED" }, headers: { origin } });
  }
  return r;
}

/** a lot with a title in the catalog (through the inventory), then the catalog page shows it */
export async function quickAddLot(page: Page, title: string) {
  const consignor = await apiConsignor(page);
  const catalogId = page.url().split("/catalogs/")[1]!.split(/[?#]/)[0]!;
  const r = await addLotViaInventory(page, catalogId, { title, consignorId: consignor.id });
  expect(r.ok(), await r.text()).toBeTruthy();
  await page.reload();
  await expect(page.getByRole("link", { name: title, exact: true })).toBeVisible();
}

export const strip = (page: Page) => page.getByTestId("strip-item");

/** Opens the camera picker (if needed) and selects a camera whose button text matches. */
export async function pickCamera(page: Page, match: RegExp) {
  const dialog = page.getByRole("dialog", { name: "בחירת מצלמה" });
  if (!(await dialog.isVisible())) await page.getByRole("button", { name: "החלפת מצלמה" }).first().click();
  await dialog.getByRole("button", { name: match }).first().click();
  await expect(page.getByRole("button", { name: "צילום (רווח)" })).toBeEnabled({ timeout: 30_000 });
}

/** Presses the shutter via the Space key and waits until the stack of shots grows. */
export async function shoot(page: Page, times: number, how: "space" | "button" = "space") {
  for (let i = 0; i < times; i++) {
    const before = await strip(page).count();
    if (how === "space") await page.keyboard.press("Space");
    else await page.getByRole("button", { name: "צילום (רווח)" }).click();
    // a shot only counts once it reached durable local storage (or beyond)
    await expect(strip(page)).toHaveCount(before + 1);
    await expect(strip(page).last()).not.toHaveAttribute("data-stage", "CAPTURING");
    await page.waitForTimeout(350); // > double-press guard (300ms)
  }
}
